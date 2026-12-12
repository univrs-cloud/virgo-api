import fs from 'fs/promises';
import path from 'path';
import * as yaml from 'js-yaml';
import camelcaseKeys from 'camelcase-keys';
import docker from '../../utils/docker_client.js';
import { createLog } from '../../utils/log.js';

const log = createLog('docker:scheduled');

const MANIFEST_ACCEPT = [
	'application/vnd.docker.distribution.manifest.list.v2+json',
	'application/vnd.oci.image.index.v1+json',
	'application/vnd.docker.distribution.manifest.v2+json',
	'application/vnd.oci.image.manifest.v1+json'
].join(',');

const parseImageRef = (image) => {
	let remaining = image;
	let registry = 'registry-1.docker.io';

	// If the first path component contains a dot, colon, or is "localhost" it's a registry host
	const firstSlash = remaining.indexOf('/');
	if (firstSlash !== -1) {
		const firstPart = remaining.slice(0, firstSlash);
		if (firstPart.includes('.') || firstPart.includes(':') || firstPart === 'localhost') {
			registry = firstPart;
			remaining = remaining.slice(firstSlash + 1);
		}
	}

	// docker.io is an alias — the actual API lives at registry-1.docker.io
	if (registry === 'docker.io') {
		registry = 'registry-1.docker.io';
	}

	// Extract tag (last colon that is not part of a port)
	const lastColon = remaining.lastIndexOf(':');
	let tag = 'latest';
	let repoPath = remaining;
	if (lastColon !== -1 && !remaining.slice(lastColon + 1).includes('/')) {
		tag = remaining.slice(lastColon + 1);
		repoPath = remaining.slice(0, lastColon);
	}

	// Docker Hub official images require the library/ namespace
	if (registry === 'registry-1.docker.io' && !repoPath.includes('/')) {
		repoPath = `library/${repoPath}`;
	}

	return { registry, repoPath, tag };
};

/**
 * Fetches the manifest digest for an image using the standard Docker Registry v2
 * WWW-Authenticate challenge-response flow. Works with any public registry.
 * Returns null (silently) for private registries or images that require credentials.
 */
const getRegistryManifest = async (image, knownDigests) => {
	const { registry, repoPath, tag } = parseImageRef(image);
	const registryBase = `https://${registry}`;

	try {
		// Step 1: Challenge request — the registry tells us where to get a token
		const challengeResponse = await fetch(`${registryBase}/v2/`);
		let authHeader = null;

		if (challengeResponse.status === 401) {
			try {
				await challengeResponse.arrayBuffer();
			} catch { }
			const wwwAuth = challengeResponse.headers.get('WWW-Authenticate') || '';

			if (wwwAuth.toLowerCase().startsWith('basic')) {
				// Basic auth means credentials are required — private registry, skip
				return null;
			}

			if (wwwAuth.toLowerCase().startsWith('bearer')) {
				const realmMatch = wwwAuth.match(/realm="([^"]+)"/i);
				const serviceMatch = wwwAuth.match(/service="([^"]+)"/i);
				if (!realmMatch) {
					throw new Error(`No realm in WWW-Authenticate header from ${registry}`);
				}

				const tokenUrl = new URL(realmMatch[1]);
				if (serviceMatch) {
					tokenUrl.searchParams.set('service', serviceMatch[1]);
				}
				tokenUrl.searchParams.set('scope', `repository:${repoPath}:pull`);

				const tokenResponse = await fetch(tokenUrl.toString());
				if (!tokenResponse.ok) {
					// Token request failed — likely a private repo, skip silently
					try {
						await tokenResponse.arrayBuffer();
					} catch { }
					return null;
				}
				const { token, access_token } = await tokenResponse.json();
				const resolved = token || access_token;
				if (!resolved) {
					return null;
				}
				authHeader = `Bearer ${resolved}`;
			}
		} else {
			try {
				await challengeResponse.arrayBuffer();
			} catch { }
		}

		// Step 2: HEAD the manifest — cheap, returns digest in response header
		const headers = { Accept: MANIFEST_ACCEPT };
		if (authHeader) {
			headers.Authorization = authHeader;
		}

		const manifestResponse = await fetch(`${registryBase}/v2/${repoPath}/manifests/${tag}`, {
			method: 'HEAD',
			headers,
		});

		if (manifestResponse.status === 429) {
			const retryAfter = manifestResponse.headers.get('Retry-After');
			log.warn(`Rate limited by registry for ${image}${retryAfter ? `, retry after ${retryAfter}s` : ''}`);
			try {
				await manifestResponse.arrayBuffer();
			} catch { }
			return null;
		}

		if (manifestResponse.status === 401 || manifestResponse.status === 403) {
			// Private registry — skip silently
			try {
				await manifestResponse.arrayBuffer();
			} catch { }
			return null;
		}

		if (!manifestResponse.ok) {
			try {
				await manifestResponse.arrayBuffer();
			} catch { }
			throw new Error(`HTTP ${manifestResponse.status} fetching manifest for ${image}`);
		}

		const digest = manifestResponse.headers.get('docker-content-digest');
		if (!digest) {
			return null;
		}

		if (knownDigests.includes(digest)) {
			return { digest, manifests: null };
		}

		const indexResponse = await fetch(`${registryBase}/v2/${repoPath}/manifests/${digest}`, { headers });
		if (!indexResponse.ok) {
			try {
				await indexResponse.arrayBuffer();
			} catch { }
			return { digest, manifests: null };
		}

		const { manifests } = await indexResponse.json();
		return { digest, manifests: (Array.isArray(manifests) ? manifests : null) };
	} catch (error) {
		log.warn(`Could not fetch digest for ${image}: ${error.message}`);
		return null;
	}
};

const toUpdate = ({ id, labels }) => {
	return { containerId: id, app: labels?.comDockerComposeProject, service: labels?.comDockerComposeService };
};

const getImageName = async (id, imageName) => {
	if (!imageName.startsWith('sha256:')) {
		return imageName;
	}

	try {
		const { Config: { Image: configImage } } = await docker.getContainer(id).inspect();
		return configImage;
	} catch (error) {
		return imageName;
	}
};

const checkForUpdates = async (module) => {
	const updates = [];
	let images;
	let containers;
	try {
		images = camelcaseKeys(await docker.listImages({ all: true, digests: true, manifests: true }), { deep: true });
		containers = camelcaseKeys(await docker.listContainers({ all: true }), { deep: true });
	} catch (error) {
		// Docker is down until setup prepares the pool it stores its data on, and it is stopped again
		// during any later pool work. Nothing is installed then, so there is nothing to check.
		log.warn(`Could not check for app updates: ${error.message}`);
		return;
	}

	// Map of imageId -> { imageName, localDigests, imageContainers[] }
	// Keyed by imageId so containers running different pulled versions of the same image
	// name each get their own digest comparison rather than sharing the first one seen.
	const imageIdMap = new Map();

	for (const { id, imageId, image: listedImageName, labels } of containers) {
		const image = images.find((image) => { return image.id === imageId; });
		if (!Array.isArray(image?.repoDigests) || image.repoDigests.length === 0) {
			continue;
		}

		const imageName = await getImageName(id, listedImageName);
		const localDigests = image.repoDigests.map((repoDigest) => { return repoDigest.split('@')[1] || null; });
		const contentDigest = image.manifests?.find((manifest) => { return manifest.kind === 'image' && manifest.imageData?.containers?.includes(id); })?.descriptor?.digest;

		// Check compose file first — if image name has changed, no registry request needed
		let resolvedByCompose = false;
		try {
			const composeFilePath = labels?.comDockerComposeProjectConfigFiles || path.join(module.appsDir, labels?.comDockerComposeProject, module.composeDir, 'docker-compose.yml');
			try {
				await fs.access(composeFilePath);
			} catch (error) {
				// Compose file doesn't exist, skip image comparison and fall back to digest comparison
				throw error;
			}

			const composeFileContent = await fs.readFile(composeFilePath, 'utf-8');
			const composeData = yaml.load(composeFileContent);
			const service = composeData?.services?.[labels?.comDockerComposeService];
			if (service?.image && imageName !== service.image) {
				updates.push(toUpdate({ id, labels }));
				resolvedByCompose = true;
			}
		} catch (error) {
			// If we can't read/parse compose file, fall back to digest comparison
		}

		if (resolvedByCompose) {
			continue;
		}

		if (!imageIdMap.has(imageId)) {
			imageIdMap.set(imageId, { imageName, localDigests, contentDigest, imageContainers: [] });
		}
		imageIdMap.get(imageId).imageContainers.push({ id, labels });
	}

	// Deduplicate registry requests by image name — one HTTP request per unique name
	const uniqueImageNames = [...new Set([...imageIdMap.values()].map((v) => { return v.imageName; }))];
	const results = await Promise.allSettled(
		uniqueImageNames.map((imageName) => {
			const knownDigests = [...imageIdMap.values()].filter((entry) => { return entry.imageName === imageName; }).flatMap((entry) => { return entry.localDigests; });
			return getRegistryManifest(imageName, knownDigests);
		})
	);

	const registryManifestByName = new Map();
	for (let i = 0; i < uniqueImageNames.length; i++) {
		const result = results[i];
		if (result.status === 'fulfilled' && result.value) {
			registryManifestByName.set(uniqueImageNames[i], result.value);
		}
	}

	// Each imageId entry is compared independently — containers still on a stale image
	// are flagged even if another container has already pulled the latest version.
	for (const { imageName, localDigests, contentDigest, imageContainers } of imageIdMap.values()) {
		const registryManifest = registryManifestByName.get(imageName);
		if (!registryManifest) {
			continue;
		}

		const isSameContent = (!!contentDigest && !!registryManifest.manifests?.some((manifest) => { return manifest.digest === contentDigest; }));
		if (!localDigests.includes(registryManifest.digest) && !isSameContent) {
			for (const container of imageContainers) {
				updates.push(toUpdate(container));
			}
		}
	}

	module.setState('updates', updates);
	module.eventEmitter.emit('app:updates:updated', module.getAppUpdatesSummary());
	module.emitState('updates');
};

const fetchStackFiles = async (module) => {
	try {
		const composeDir = module.composeDir;
		const appsDir = module.appsDir;

		// Check if apps directory exists
		try {
			await fs.access(appsDir);
		} catch (error) {
			log.warn(`Apps directory ${appsDir} does not exist. Skipping compose files update.`);
			return;
		}

		// Get all installed applications from module state (configured)
		const configured = module.getState('configured') || [];
		const installedApps = configured.filter((item) => { return item.type === 'app'; });

		// Get templates from module state
		const templates = module.getState('templates') || [];

		// Update compose files for each installed app that has a template
		for (const app of installedApps) {
			const appName = app.name;
			const template = module.findTemplateByAppName(templates, appName);

			if (!template) {
				continue; // Skip if no template exists for this app
			}

			// Only update if template has repository information
			if (!template.repository?.url || !template.repository?.stackfile) {
				continue;
			}

			try {
				const composeFilePath = path.join(appsDir, appName, composeDir, 'docker-compose.yml');

				// Check if docker-compose.yml file exists
				try {
					await fs.access(composeFilePath);
				} catch (error) {
					// File doesn't exist, skip
					continue;
				}

				// Download the template
				const response = await fetch(`${template.repository.url}${template.repository.stackfile}`);
				if (!response.ok) {
					log.warn(`Failed to download template for ${appName}: HTTP ${response.status}`);
					continue;
				}

				const stack = await response.text();

				// Replace the docker-compose.yml file
				await fs.writeFile(composeFilePath, stack, 'utf-8');
				await module.ensureAppDirEnv(path.dirname(composeFilePath));
				log.info(`Updated docker-compose.yml for ${appName}`);
			} catch (error) {
				log.warn(`Error updating compose file for ${appName}:`, error.message);
			}
		}
	} catch (error) {
		log.error(`Error updating compose files:`, error);
	}
};

const register = (module) => {
	checkForUpdates(module)
		.catch((error) => { log.error('checkForUpdates:', error); });

	// Schedule updates checker to run daily at midnight
	module.addJobSchedule(
		'app:updates:check',
		{ pattern: '0 0 0 * * *' }
	);

	// Schedule templates fetcher to run every hour at minute 1
	module.addJobSchedule(
		'app:templates:fetch',
		{ pattern: '0 1 * * * *' }
	);

	// Schedule compose files updater to run daily at midnight
	module.addJobSchedule(
		'app:stackfiles:fetch',
		{ pattern: '0 0 0 * * *' }
	);
};

export default {
	name: 'scheduled',
	register,
	jobs: {
		'app:updates:check': async (job, module) => {
			await checkForUpdates(module);
			return ``;
		},
		'app:templates:fetch': async (job, module) => {
			module.eventEmitter.emit('app:templates:fetch');
			return ``;
		},
		'app:stackfiles:fetch': async (job, module) => {
			await fetchStackFiles(module);
			return ``;
		}
	}
};

import { createWriteStream, promises as fs } from 'fs';
import path from 'path';
import stream from 'stream';
import { promisify } from 'util';
import dockerCompose from 'docker-compose';
import { execa } from 'execa';
import camelcaseKeys from 'camelcase-keys';
import docker from '../../utils/docker_client.js';
import dockerPullProgressParser from '../../utils/docker_pull_progress_parser.js';
import DataService from '../../database/data_service.js';
import { holdsVirtualIp } from '../../utils/virtual_ip.js';
import { IMAGES_PROPERTY, SCOPE_PROPERTY, NODE_SCOPE } from '../../utils/pool.js';

const streamPipeline = promisify(stream.pipeline);
const SNAPSHOT_PREFIX = 'update_';

const generateSnapshotName = () => {
	const now = new Date();
	const pad = (value) => { return String(value).padStart(2, '0'); };
	return `${SNAPSHOT_PREFIX}${now.getUTCFullYear()}-${pad(now.getUTCMonth() + 1)}-${pad(now.getUTCDate())}_${pad(now.getUTCHours())}:${pad(now.getUTCMinutes())}:${pad(now.getUTCSeconds())}`;
};

const getServiceImageDigests = async (containers) => {
	const images = camelcaseKeys(await docker.listImages({ all: true, digests: true }), { deep: true });
	const result = {};
	for (const container of containers) {
		const image = images.find((image) => { return image.id === container.imageId; });
		const digest = image?.repoDigests?.[0]?.split('@')[1];
		if (digest) {
			result[container.labels?.comDockerComposeService] = { image: container.image, digest };
		}
	}
	return result;
};

const takeSnapshot = async (job, module, name, title, containers) => {
	const dataset = `${module.appsDataset}/${name}`;
	const snapshotName = generateSnapshotName();
	await module.updateJobProgress(job, `Taking ${title} snapshot...`);
	try {
		await execa('zfs', ['snapshot', '-r', '-o', `${IMAGES_PROPERTY}=${JSON.stringify(await getServiceImageDigests(containers))}`, `${dataset}@${snapshotName}`]);
	} catch (error) {
		throw new Error(`Could not take ${title} snapshot.`);
	}

	const { stdout: zfsList } = await execa('zfs', ['list', '-t', 'snapshot', '-j', '-o', 'name', '-d', '1', dataset]);
	const previousSnapshots = Object.keys(JSON.parse(zfsList || '{}')?.datasets || {}).filter((name) => {
		const [, current] = name.split('@');
		return current?.startsWith(SNAPSHOT_PREFIX) && current !== snapshotName;
	});
	for (const previousSnapshot of previousSnapshots) {
		await execa('zfs', ['destroy', '-r', previousSnapshot]);
	}
};

const isNodeApp = async (module, name) => {
	const dataset = `${module.appsDataset}/${name}`;
	const { exitCode, stdout: zfsGet } = await execa('zfs', ['get', '-j', SCOPE_PROPERTY, dataset], { reject: false });
	return (exitCode === 0 && JSON.parse(zfsGet || '{}')?.datasets?.[dataset]?.properties?.[SCOPE_PROPERTY]?.value?.toLowerCase() === NODE_SCOPE);
};

const updateApp = async (job, module) => {
	const { config } = job.data;
	const existingApp = await DataService.getApplication(config?.name);
	if (!existingApp) {
		throw new Error(`App not found.`);
	}

	if (!await holdsVirtualIp() && !await isNodeApp(module, config.name)) {
		throw new Error('Apps run only on the node holding the virtual IP.');
	}

	const containers = await module.findContainersByAppName(config.name);
	if (containers.length === 0) {
		throw new Error(`Containers for app '${config.name}' not found.`);
	}
	
	const container = containers[0];
	const composeProject = container.labels?.comDockerComposeProject;
	const composeProjectDir = container.labels?.comDockerComposeProjectWorkingDir || path.join(module.appsDir, composeProject, module.composeDir);
	await module.updateJobProgress(job, `${existingApp.title} update starting...`);
	await takeSnapshot(job, module, config.name, existingApp.title, containers);
	const template = module.findTemplateByAppName(await module.refreshTemplates(), config.name);
	if (template) {
		const changes = module.templateDetails(template, config.name);
		if (typeof template.embed === 'boolean') {
			changes.canEmbed = template.embed;
		}
		try {
			const response = await fetch(`${template.repository.url}${template.repository.stackfile}`);
			if (response.ok) {
				const stack = await response.text();
				await module.updateJobProgress(job, `Writing ${template.title} project template...`);
				await fs.writeFile(path.join(composeProjectDir, 'docker-compose.yml'), stack, 'utf-8');
				const icon = template.logo.split('/').pop();
				const responseIcon = await fetch(template.logo);
				if (responseIcon.ok) {
					await streamPipeline(responseIcon.body, createWriteStream(path.join(module.appIconsDir, icon)));
					changes.icon = icon;
				}
			}
		} catch (error) {}
		await DataService.updateApplication(config.name, changes);
		module.eventEmitter.emit('configured:updated');
	}

	await module.ensureAppDirEnv(composeProjectDir);
	await module.updateJobProgress(job, `Downloading ${existingApp.title}...`);
	const parsePullProgress = dockerPullProgressParser();
	await dockerCompose.pullAll({
		cwd: composeProjectDir,
		composeOptions: [['-p', composeProject], ['--progress', 'json']],
		callback: (chunk) => {
			const progress = parsePullProgress(chunk);
			if (progress) {
				module.updateJobProgress(job, `Downloading ${existingApp.title}...`, progress);
			}
		}
	});
	await module.updateJobProgress(job, `Updating ${existingApp.title}...`);
	await dockerCompose.upAll({
		cwd: composeProjectDir,
		composeOptions: [['-p', composeProject]],
		commandOptions: ['--remove-orphans'],
		callback: (chunk) => {
			module.updateJobProgress(job, chunk.toString());
		}
	});

	await module.updateJobProgress(job, `Cleaning up...`);
	await docker.pruneImages();
	let updates = module.toArray(module.getState('updates')).filter((update) => {
		return !containers.some((container) => { return container.id === update.containerId; });
	});
	module.setState('updates', updates);
	module.eventEmitter.emit('app:updates:updated', module.getAppUpdatesSummary());
	module.emitState('updates');
	module.eventEmitter.emit('app:changed', { name: existingApp.name });
	return `${existingApp.title} updated.`;
};

export default {
	name: 'stack_update',
	commands: {
		'app:stack:update': { job: 'app:stack:update' }
	},
	jobs: {
		'app:stack:update': (job, module) => {
			return module.withAppLock(job.data?.config?.name, async () => {
				try {
					return await updateApp(job, module);
				} finally {
					module.eventEmitter.emit('host:storage:snapshots:fetch');
				}
			});
		}
	}
};

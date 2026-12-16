import crypto from 'crypto';
import { promises as fs } from 'fs';
import path from 'path';
import { execa } from 'execa';
import ini from 'ini';
import DataService from '../../database/data_service.js';
import * as discovery from './discovery.js';
import * as sanoid from '../../utils/sanoid.js';
import { holdsVirtualIp } from '../../utils/virtual_ip.js';
import { POOL_NAME, APPS_DATASET, FOLDERS_DATASET, BACKUP_DISKS_DATASET, CONFIG_ASSETS_DIR, SHARES_CONFIG_DIR, RECEIVED_SETTINGS_DIR, REPLICAS_SETTINGS_DIR, SCOPE_PROPERTY, NODE_SCOPE } from '../../utils/pool.js';
import { createLog } from '../../utils/log.js';

const log = createLog('host:cluster_settings');

const SETTINGS_FILE = 'settings.json';
const SHARES_FOLDER = 'shares';
const ASSETS_FOLDER = 'assets';
const SHARE_FILES = ['downloads.conf', 'folders.conf', 'time_capsule.conf'];
const ASSET_FOLDERS = ['apps', 'shortcuts'];
const ASSET_PATTERN = /^(apps|shortcuts)\/[a-z0-9][a-z0-9._-]{0,254}$/i;
const DIGEST_PATTERN = /^[0-9a-f]{64}$/;
const NAME_PATTERN = /^[a-z0-9][a-z0-9_.-]{0,127}$/i;
const PARENT_DATASETS = [POOL_NAME, APPS_DATASET, FOLDERS_DATASET, BACKUP_DISKS_DATASET];
const REPLICATED_PARENTS = [APPS_DATASET, FOLDERS_DATASET, BACKUP_DISKS_DATASET];
const RETENTION_KEYS = ['frequently', 'hourly', 'daily', 'weekly', 'monthly', 'yearly'];

let hostModule = null;
let syncing = false;
let syncAgain = false;
let isHolder = null;
const sent = new Map();
const assetQueues = new Map();

const digestOf = (content) => {
	return crypto.createHash('sha256').update(content).digest('hex');
};

const readNodeApps = async () => {
	const { exitCode, stdout: zfsGet } = await execa('zfs', ['get', '-j', '-r', '-d', '1', SCOPE_PROPERTY, APPS_DATASET], { reject: false });
	if (exitCode !== 0) {
		return [];
	}

	return Object.values(JSON.parse(zfsGet || '{}')?.datasets || {}).filter((dataset) => {
		return dataset.name !== APPS_DATASET && dataset.properties?.[SCOPE_PROPERTY]?.value?.toLowerCase() === NODE_SCOPE;
	}).map((dataset) => { return dataset.name.slice(APPS_DATASET.length + 1).toLowerCase(); });
};

const readAssets = async (directory) => {
	const assets = [];
	for (const folder of ASSET_FOLDERS) {
		const entries = await fs.readdir(path.join(directory, folder), { withFileTypes: true }).catch(() => { return []; });
		for (const entry of entries.filter((file) => { return file.isFile() && ASSET_PATTERN.test(`${folder}/${file.name}`); })) {
			const content = await fs.readFile(path.join(directory, folder, entry.name)).catch(() => { return null; });
			if (content !== null) {
				assets.push({ path: `${folder}/${entry.name}`, digest: digestOf(content) });
			}
		}
	}

	return assets;
};

const readPolicies = async () => {
	const { exitCode, stdout: zfsList } = await execa('zfs', ['list', '-j', '-d', '1', '-o', 'name', ...REPLICATED_PARENTS], { reject: false });
	if (exitCode !== 0) {
		return [];
	}

	const datasets = Object.keys(JSON.parse(zfsList || '{}')?.datasets || {}).filter((name) => { return !REPLICATED_PARENTS.includes(name); });
	const policies = await sanoid.getPolicies(datasets);
	return datasets.filter((dataset) => { return policies[dataset]; }).map((dataset) => {
		return { dataset, mode: policies[dataset].mode, retention: policies[dataset].retention };
	});
};

const buildPackage = async () => {
	const nodeApps = await readNodeApps();
	const configured = (await DataService.getConfigured()).filter((entry) => {
		return !(entry.type === 'app' && nodeApps.includes(entry.name.toLowerCase()));
	});
	const shares = {};
	for (const file of SHARE_FILES) {
		const content = await fs.readFile(path.join(SHARES_CONFIG_DIR, file), 'utf8').catch(() => { return null; });
		if (content !== null) {
			shares[file] = content;
		}
	}

	return {
		applications: configured.filter((entry) => { return entry.type === 'app'; }).map((entry) => {
			return { name: entry.name, title: entry.title, icon: entry.icon, category: entry.category, canBeRemoved: entry.canBeRemoved, canEmbed: entry.canEmbed };
		}),
		orders: configured.filter((entry) => { return Number.isInteger(entry.order); }).map((entry) => {
			return { type: entry.type, name: entry.name, order: entry.order };
		}),
		shares,
		policies: await readPolicies(),
		assets: await readAssets(CONFIG_ASSETS_DIR)
	};
};

const sync = async () => {
	if (syncing) {
		syncAgain = true;
		return;
	}

	syncing = true;
	try {
		do {
			syncAgain = false;
			const { peers, externalPeers } = await DataService.getConfiguration();
			const recipients = (externalPeers || []).filter((peer) => { return peer.role === 'recipient'; });
			if ((!(peers || []).length && !recipients.length) || !await holdsVirtualIp()) {
				sent.clear();
				continue;
			}

			const visible = new Set(discovery.discover().map((node) => { return node.id; }));
			const payload = await buildPackage();
			const digest = JSON.stringify(payload);
			for (const peer of [...(peers || []).filter((entry) => { return visible.has(entry.id); }), ...recipients].filter((entry) => { return sent.get(entry.id) !== digest; })) {
				sent.set(peer.id, digest);
				try {
					await hostModule.getPlugin('peer').call(peer.id, 'cluster:settings:sync', payload);
					log.info(`Sent the apps, share settings and icons to ${peer.name || peer.address}.`);
				} catch (error) {
					sent.delete(peer.id);
					log.warn(`Could not send the apps, share settings and icons to ${peer.name || peer.address}:`, error);
				}
			}
		} while (syncAgain);
	} catch (error) {
		log.warn('Could not send the apps, share settings and icons:', error);
	} finally {
		syncing = false;
	}
};

const readIncoming = (payload) => {
	const isObject = (value) => { return (typeof value === 'object' && value !== null); };
	return {
		applications: (Array.isArray(payload?.applications) ? payload.applications : []).filter((application) => {
			return (isObject(application) && typeof application.name === 'string' && NAME_PATTERN.test(application.name));
		}),
		orders: (Array.isArray(payload?.orders) ? payload.orders : []).filter((entry) => {
			return (isObject(entry) && ['app', 'shortcut'].includes(entry.type) && typeof entry.name === 'string' && Number.isInteger(entry.order));
		}),
		policies: (Array.isArray(payload?.policies) ? payload.policies : []).filter((policy) => {
			return (isObject(policy) && typeof policy.dataset === 'string' && REPLICATED_PARENTS.some((parent) => { return policy.dataset.startsWith(`${parent}/`) && NAME_PATTERN.test(policy.dataset.slice(parent.length + 1)); }) && sanoid.MODES.includes(policy.mode) && RETENTION_KEYS.every((key) => { return Number.isInteger(policy.retention?.[key]) && policy.retention[key] >= 0; }));
		}),
		shares: Object.fromEntries(SHARE_FILES.filter((file) => { return typeof payload?.shares?.[file] === 'string'; }).map((file) => { return [file, payload.shares[file]]; })),
		assets: (Array.isArray(payload?.assets) ? payload.assets : []).filter((asset) => {
			return (isObject(asset) && typeof asset.path === 'string' && ASSET_PATTERN.test(asset.path) && typeof asset.digest === 'string' && DIGEST_PATTERN.test(asset.digest));
		})
	};
};

const fetchAssets = async (peer, directory, assets) => {
	const assetsDirectory = path.join(directory, ASSETS_FOLDER);
	const current = await readAssets(assetsDirectory);
	for (const asset of assets.filter((entry) => { return !current.some((file) => { return file.path === entry.path && file.digest === entry.digest; }); })) {
		try {
			const answer = await hostModule.getPlugin('peer').call(peer.id, 'cluster:settings:asset', { path: asset.path });
			if (typeof answer?.data !== 'string') {
				throw new Error(`${peer.name || peer.address} did not send ${asset.path}.`);
			}

			await fs.mkdir(path.dirname(path.join(assetsDirectory, asset.path)), { recursive: true, mode: 0o700 });
			await fs.writeFile(path.join(assetsDirectory, asset.path), Buffer.from(answer.data, 'base64'));
		} catch (error) {
			log.warn(`Could not take the icon ${asset.path} from ${peer.name || peer.address}:`, error);
		}
	}

	for (const file of current.filter((entry) => { return !assets.some((asset) => { return asset.path === entry.path; }); })) {
		await fs.rm(path.join(assetsDirectory, file.path), { force: true });
	}
};

const store = async (peer, directory, payload, afterAssets) => {
	const incoming = readIncoming(payload);
	try {
		await fs.mkdir(path.join(directory, SHARES_FOLDER), { recursive: true, mode: 0o700 });
		await fs.writeFile(path.join(directory, SETTINGS_FILE), `${JSON.stringify({ applications: incoming.applications, orders: incoming.orders, policies: incoming.policies }, null, '\t')}\n`, { encoding: 'utf8', mode: 0o600 });
		for (const file of SHARE_FILES) {
			if (incoming.shares[file] === undefined) {
				await fs.rm(path.join(directory, SHARES_FOLDER, file), { force: true });
			} else {
				await fs.writeFile(path.join(directory, SHARES_FOLDER, file), incoming.shares[file], { encoding: 'utf8', mode: 0o600 });
			}
		}
	} catch (error) {
		log.warn(`Could not keep the apps and share settings from ${peer.name || peer.address}:`, error);
		return { status: 'failed', message: 'The apps and share settings could not be kept.' };
	}

	const queued = (assetQueues.get(directory) ?? Promise.resolve()).then(() => { return fetchAssets(peer, directory, incoming.assets); }).then(afterAssets).catch((error) => {
		log.warn(`Could not apply the icons from ${peer.name || peer.address}:`, error);
	});
	assetQueues.set(directory, queued);
	return { status: 'ok' };
};

const receive = async (peer, payload) => {
	if (await holdsVirtualIp()) {
		return { status: 'failed', message: 'This node holds the virtual IP and keeps its own apps and share settings.' };
	}

	const sender = discovery.discover().find((node) => { return node.id === peer.id; });
	if (!sender?.holdsVirtualIp) {
		return { status: 'failed', message: 'Apps and share settings are only taken from the node holding the virtual IP.' };
	}

	const answer = await store(peer, RECEIVED_SETTINGS_DIR, payload, async () => {
		await applyAssets();
		hostModule.eventEmitter.emit('configured:updated');
	});
	if (answer.status === 'ok') {
		await applyReceived();
	}

	return answer;
};

const keep = async (peer, payload) => {
	const answer = await store(peer, path.join(REPLICAS_SETTINGS_DIR, peer.id), payload, () => {});
	if (answer.status === 'ok') {
		await applyPruning(peer.id);
	}

	return answer;
};

const applyPruning = async (sourceId) => {
	let settings = null;
	try {
		settings = readIncoming(JSON.parse(await fs.readFile(path.join(REPLICAS_SETTINGS_DIR, sourceId, SETTINGS_FILE), 'utf8')));
	} catch (error) {
		return;
	}

	const parent = `${POOL_NAME}/replicas/${sourceId}`;
	const { exitCode, stdout: zfsList } = await execa('zfs', ['list', '-j', '-r', '-o', 'name', parent], { reject: false });
	const existing = (exitCode === 0 ? Object.keys(JSON.parse(zfsList || '{}')?.datasets || {}) : []);
	for (const policy of settings.policies) {
		const local = `${parent}/${policy.dataset.slice(POOL_NAME.length + 1)}`;
		if (!existing.includes(local)) {
			continue;
		}

		try {
			await (policy.mode === 'enabled' ? sanoid.setPruning(local, policy.retention) : sanoid.setMode(local, 'paused'));
		} catch (error) {
			log.warn(`Could not set how long ${local} keeps its snapshots:`, error);
		}
	}
};

const applyAllPruning = async () => {
	const sources = await fs.readdir(REPLICAS_SETTINGS_DIR, { withFileTypes: true }).catch(() => { return []; });
	for (const source of sources.filter((entry) => { return entry.isDirectory(); })) {
		await applyPruning(source.name);
	}
};

const readAsset = async (payload) => {
	const assetPath = payload?.path;
	if (typeof assetPath !== 'string' || !ASSET_PATTERN.test(assetPath)) {
		return { status: 'failed', message: 'No such icon.' };
	}

	try {
		return { status: 'ok', data: (await fs.readFile(path.join(CONFIG_ASSETS_DIR, assetPath))).toString('base64') };
	} catch (error) {
		return { status: 'failed', message: 'No such icon.' };
	}
};

const readMountedDatasets = async () => {
	const { stdout: zfsList } = await execa('zfs', ['list', '-j', '-o', 'name,mountpoint,mounted']);
	return Object.values(JSON.parse(zfsList || '{}')?.datasets || {}).filter((dataset) => {
		return dataset.properties?.mounted?.value === 'yes' && !PARENT_DATASETS.includes(dataset.name);
	}).map((dataset) => { return dataset.properties.mountpoint.value; });
};

const applyApplications = async (settings) => {
	const nodeApps = await readNodeApps();
	const isNodeApp = (name) => { return nodeApps.includes(name.toLowerCase()); };
	const applications = settings.applications.filter((application) => { return !isNodeApp(application.name); });
	for (const application of applications) {
		if (await DataService.hasApplication(application.name)) {
			await DataService.updateApplication(application.name, { title: application.title, icon: application.icon, category: application.category, canBeRemoved: application.canBeRemoved, canEmbed: application.canEmbed });
		} else {
			await DataService.setApplication(application);
		}
	}

	for (const application of (await DataService.getApplications()).filter((entry) => { return !isNodeApp(entry.name) && !applications.some((received) => { return received.name === entry.name; }); })) {
		await DataService.deleteApplication(application.name);
	}

	const configured = await DataService.getConfigured();
	for (const entry of settings.orders) {
		const item = configured.find((candidate) => { return candidate.type === entry.type && candidate.name === entry.name; });
		if (item) {
			await DataService.setItemOrder(item.id, entry.type, entry.order);
		}
	}
};

const applyAssets = async () => {
	for (const asset of await readAssets(path.join(RECEIVED_SETTINGS_DIR, ASSETS_FOLDER))) {
		await fs.mkdir(path.dirname(path.join(CONFIG_ASSETS_DIR, asset.path)), { recursive: true });
		await fs.copyFile(path.join(RECEIVED_SETTINGS_DIR, ASSETS_FOLDER, asset.path), path.join(CONFIG_ASSETS_DIR, asset.path));
	}
};

const applyShares = async () => {
	const mountpoints = await readMountedDatasets();
	const isServable = (sharePath) => {
		return (typeof sharePath === 'string' && mountpoints.some((mountpoint) => { return sharePath === mountpoint || sharePath.startsWith(`${mountpoint}/`); }));
	};
	for (const file of SHARE_FILES) {
		const content = await fs.readFile(path.join(RECEIVED_SETTINGS_DIR, SHARES_FOLDER, file), 'utf8').catch(() => { return null; });
		if (content === null) {
			continue;
		}

		const sections = ini.parse(content);
		for (const [name, section] of Object.entries(sections)) {
			if (!isServable(section.path)) {
				section.available = 'no';
			}
		}

		await fs.writeFile(path.join(SHARES_CONFIG_DIR, file), ini.stringify(sections), 'utf8');
	}

	await execa('smbcontrol', ['all', 'reload-config'], { reject: false });
};

const applyReceived = async () => {
	let settings = null;
	try {
		settings = readIncoming(JSON.parse(await fs.readFile(path.join(RECEIVED_SETTINGS_DIR, SETTINGS_FILE), 'utf8')));
	} catch (error) {
		return;
	}

	for (const [label, apply] of [['apps', () => { return applyApplications(settings); }], ['icons', applyAssets], ['share settings', applyShares]]) {
		try {
			await apply();
		} catch (error) {
			log.error(`Could not apply the received ${label}:`, error);
		}
	}

	hostModule.eventEmitter.emit('configured:updated');
	hostModule.eventEmitter.emit('shares:updated');
};

const followVirtualIp = async () => {
	const holds = await holdsVirtualIp();
	if (holds && isHolder === false) {
		log.info('This node took over the virtual IP; applying the apps, share settings and icons it received.');
		await applyReceived();
		await fs.rm(path.join(RECEIVED_SETTINGS_DIR, SETTINGS_FILE), { force: true });
		await fs.rm(path.join(RECEIVED_SETTINGS_DIR, SHARES_FOLDER), { recursive: true, force: true });
	}

	isHolder = holds;
};

const register = (module) => {
	hostModule = module;
	holdsVirtualIp().then((holds) => { isHolder = holds; });
	sync();
	module.eventEmitter
		.on('configured:updated', () => {
			sync();
		})
		.on('shares:updated', () => {
			sync();
		})
		.on('host:peers:updated', () => {
			sync();
		})
		.on('host:peers:external:updated', () => {
			sync();
		})
		.on('host:network:virtualIp:updated', async () => {
			await followVirtualIp();
			sync();
		})
		.on('host:discovery:updated', () => {
			sync();
		})
		.on('replication:received', async () => {
			await applyAllPruning();
			if (await holdsVirtualIp()) {
				return;
			}

			await applyReceived();
		});
};

export default {
	name: 'cluster_settings',
	register,
	receive,
	keep,
	readAsset
};

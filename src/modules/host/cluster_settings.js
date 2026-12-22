import crypto from 'crypto';
import { promises as fs } from 'fs';
import path from 'path';
import { execa } from 'execa';
import ini from 'ini';
import DataService from '../../database/data_service.js';
import * as sanoidUtils from '../../utils/sanoid.js';
import * as virtualIpUtils from '../../utils/virtual_ip.js';
import * as datasetsUtils from '../../utils/datasets.js';
import * as poolUtils from '../../utils/pool.js';
import * as externalPeersUtils from '../../utils/external_peers.js';
import { createLog } from '../../utils/log.js';

const log = createLog('host:cluster_settings');

const SETTINGS_FILE = 'settings.json';
const SHARES_FOLDER = 'shares';
const ASSETS_FOLDER = 'assets';
const ASSET_FOLDERS = ['apps', 'shortcuts'];
const DIGEST_PATTERN = /^[0-9a-f]{64}$/;
const NAME_PATTERN = /^[a-z0-9][a-z0-9_.-]{0,127}$/i;

let hostModule = null;
let isHolder = null;
const assetQueues = new Map();

const digestOf = (content) => {
	return crypto.createHash('sha256').update(content).digest('hex');
};

const isAssetPath = (assetPath) => {
	const [folder, name, ...rest] = assetPath.split('/');
	return (rest.length === 0 && ASSET_FOLDERS.includes(folder.toLowerCase()) && poolUtils.ICON_NAME_PATTERN.test(name ?? ''));
};

const readAssets = async (directory) => {
	const assets = [];
	for (const folder of ASSET_FOLDERS) {
		const entries = await fs.readdir(path.join(directory, folder), { withFileTypes: true }).catch(() => { return []; });
		for (const entry of entries.filter((file) => { return file.isFile() && poolUtils.ICON_NAME_PATTERN.test(file.name); })) {
			const content = await fs.readFile(path.join(directory, folder, entry.name)).catch(() => { return null; });
			if (content !== null) {
				assets.push({ path: `${folder}/${entry.name}`, digest: digestOf(content) });
			}
		}
	}

	return assets.sort((first, second) => { return first.path.localeCompare(second.path); });
};

const readPolicies = async () => {
	const { exitCode, stdout: zfsList } = await execa('zfs', ['list', '-j', '-d', '1', '-o', 'name', ...poolUtils.REPLICATED_PARENTS], { reject: false });
	if (exitCode !== 0) {
		return [];
	}

	const datasets = Object.keys(JSON.parse(zfsList || '{}')?.datasets || {}).filter((name) => { return !poolUtils.REPLICATED_PARENTS.includes(name); });
	const policies = await sanoidUtils.getPolicies(datasets);
	return datasets.filter((dataset) => { return policies[dataset]; }).map((dataset) => {
		return { dataset, mode: policies[dataset].mode, retention: policies[dataset].retention };
	});
};

const buildPackage = async () => {
	const nodeApps = await datasetsUtils.readNodeApps();
	const configured = (await DataService.getConfigured()).filter((entry) => {
		return !(entry.type === 'app' && nodeApps.includes(entry.name.toLowerCase()));
	});
	const shares = {};
	for (const file of poolUtils.SHARE_FILES) {
		const content = await fs.readFile(path.join(poolUtils.SHARES_CONFIG_DIR, file), 'utf8').catch(() => { return null; });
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
		assets: await readAssets(poolUtils.CONFIG_ASSETS_DIR)
	};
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
			return (isObject(policy) && typeof policy.dataset === 'string' && poolUtils.REPLICATED_PARENTS.some((parent) => { return policy.dataset.startsWith(`${parent}/`) && NAME_PATTERN.test(policy.dataset.slice(parent.length + 1)); }) && sanoidUtils.MODES.includes(policy.mode) && sanoidUtils.RETENTION_KEYS.every((key) => { return Number.isInteger(policy.retention?.[key]) && policy.retention[key] >= 0; }));
		}),
		shares: Object.fromEntries(poolUtils.SHARE_FILES.filter((file) => { return typeof payload?.shares?.[file] === 'string'; }).map((file) => { return [file, payload.shares[file]]; })),
		assets: (Array.isArray(payload?.assets) ? payload.assets : []).filter((asset) => {
			return (isObject(asset) && typeof asset.path === 'string' && isAssetPath(asset.path) && typeof asset.digest === 'string' && DIGEST_PATTERN.test(asset.digest));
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
		for (const file of poolUtils.SHARE_FILES) {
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
	return store(peer, poolUtils.RECEIVED_SETTINGS_DIR, payload, applyReceived);
};

const keep = async (peer, payload) => {
	const answer = await store(peer, path.join(poolUtils.REPLICAS_SETTINGS_DIR, externalPeersUtils.storeIdOf(peer)), payload, () => {});
	if (answer.status === 'ok') {
		await applyPruning(externalPeersUtils.storeIdOf(peer));
	}

	return answer;
};

const applyPruning = async (storeId) => {
	let settings = null;
	try {
		settings = readIncoming(JSON.parse(await fs.readFile(path.join(poolUtils.REPLICAS_SETTINGS_DIR, storeId, SETTINGS_FILE), 'utf8')));
	} catch (error) {
		return;
	}

	const parent = `${poolUtils.REPLICAS_DATASET}/${storeId}`;
	const { exitCode, stdout: zfsList } = await execa('zfs', ['list', '-j', '-r', '-o', 'name', parent], { reject: false });
	const existing = (exitCode === 0 ? Object.keys(JSON.parse(zfsList || '{}')?.datasets || {}) : []);
	for (const policy of settings.policies) {
		const local = `${parent}/${policy.dataset.slice(poolUtils.POOL_NAME.length + 1)}`;
		if (!existing.includes(local)) {
			continue;
		}

		try {
			await (policy.mode === 'enabled' ? sanoidUtils.setPruning(local, policy.retention) : sanoidUtils.setMode(local, 'paused'));
		} catch (error) {
			log.warn(`Could not set how long ${local} keeps its snapshots:`, error);
		}
	}
};

const applyAllPruning = async () => {
	const stores = await fs.readdir(poolUtils.REPLICAS_SETTINGS_DIR, { withFileTypes: true }).catch(() => { return []; });
	for (const store of stores.filter((entry) => { return entry.isDirectory(); })) {
		await applyPruning(store.name);
	}
};

const readAsset = async (payload) => {
	const assetPath = payload?.path;
	if (typeof assetPath !== 'string' || !isAssetPath(assetPath)) {
		return { status: 'failed', message: 'No such icon.' };
	}

	try {
		return { status: 'ok', data: (await fs.readFile(path.join(poolUtils.CONFIG_ASSETS_DIR, assetPath))).toString('base64') };
	} catch (error) {
		return { status: 'failed', message: 'No such icon.' };
	}
};

const applyApplications = async (settings) => {
	const nodeApps = await datasetsUtils.readNodeApps();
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
	for (const asset of await readAssets(path.join(poolUtils.RECEIVED_SETTINGS_DIR, ASSETS_FOLDER))) {
		await fs.mkdir(path.dirname(path.join(poolUtils.CONFIG_ASSETS_DIR, asset.path)), { recursive: true });
		await fs.copyFile(path.join(poolUtils.RECEIVED_SETTINGS_DIR, ASSETS_FOLDER, asset.path), path.join(poolUtils.CONFIG_ASSETS_DIR, asset.path));
	}
};

const applyShares = async () => {
	const mountpoints = (await datasetsUtils.readMountpoints()).filter((dataset) => { return dataset.isMounted; });
	const isServable = (sharePath) => {
		return (typeof sharePath === 'string' && Boolean(datasetsUtils.datasetOf(mountpoints, sharePath)));
	};
	for (const file of poolUtils.SHARE_FILES) {
		const content = await fs.readFile(path.join(poolUtils.RECEIVED_SETTINGS_DIR, SHARES_FOLDER, file), 'utf8').catch(() => { return null; });
		if (content === null) {
			continue;
		}

		const sections = ini.parse(content);
		for (const [name, section] of Object.entries(sections)) {
			if (!isServable(section.path)) {
				section.available = 'no';
			}
		}

		await fs.writeFile(path.join(poolUtils.SHARES_CONFIG_DIR, file), ini.stringify(sections), 'utf8');
	}

	await execa('smbcontrol', ['all', 'reload-config'], { reject: false });
};

const applyReceived = async () => {
	let settings = null;
	try {
		settings = readIncoming(JSON.parse(await fs.readFile(path.join(poolUtils.RECEIVED_SETTINGS_DIR, SETTINGS_FILE), 'utf8')));
	} catch (error) {
		return;
	}

	for (const [label, apply] of [['icons', applyAssets], ['apps', () => { return applyApplications(settings); }], ['share settings', applyShares]]) {
		try {
			await apply();
		} catch (error) {
			log.error(`Could not apply the received ${label}:`, error);
		}
	}

	hostModule.eventEmitter.emit('configured:updated');
	hostModule.eventEmitter.emit('shares:updated');
};

const queueReceived = (task) => {
	const queued = (assetQueues.get(poolUtils.RECEIVED_SETTINGS_DIR) ?? Promise.resolve()).then(task).catch((error) => {
		log.warn('Could not apply the received apps, share settings and icons:', error);
	});
	assetQueues.set(poolUtils.RECEIVED_SETTINGS_DIR, queued);
	return queued;
};

const clearReceived = async () => {
	await fs.rm(path.join(poolUtils.RECEIVED_SETTINGS_DIR, SETTINGS_FILE), { force: true });
	await fs.rm(path.join(poolUtils.RECEIVED_SETTINGS_DIR, SHARES_FOLDER), { recursive: true, force: true });
};

const followVirtualIp = async () => {
	const holds = await virtualIpUtils.holdsVirtualIp();
	if (holds && isHolder === false) {
		log.info('This node took over the virtual IP; applying the apps, share settings and icons it received.');
		await queueReceived(async () => {
			await applyReceived();
			await clearReceived();
		});
		hostModule.eventEmitter.emit('cluster:settings:applied');
	}

	isHolder = holds;
};

const register = (module) => {
	hostModule = module;
	virtualIpUtils.alreadyHeldVirtualIp().then((holds) => { isHolder = holds; });
	module.eventEmitter
		.on('host:network:virtualIp:updated', () => {
			followVirtualIp();
		})
		.on('cluster:state:adopted', async () => {
			if (await virtualIpUtils.holdsVirtualIp()) {
				queueReceived(clearReceived);
			}
		})
		.on('replication:received', async () => {
			await applyAllPruning();
			if (await virtualIpUtils.holdsVirtualIp()) {
				return;
			}

			await applyReceived();
		});
};

export default {
	name: 'cluster_settings',
	register,
	buildPayload: buildPackage,
	receive,
	keep,
	readAsset
};

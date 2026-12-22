import { promises as fs } from 'fs';
import path from 'path';
import { execa } from 'execa';
import ini from 'ini';
import DataService from '../../database/data_service.js';
import * as virtualIpUtils from '../../utils/virtual_ip.js';
import * as datasetsUtils from '../../utils/datasets.js';
import * as poolUtils from '../../utils/pool.js';
import * as appsUtils from '../../utils/apps.js';
import { createLog } from '../../utils/log.js';

const log = createLog('host:switch_over');

const STATE_KEY = 'switchOverState';
const REPLICATION_TIMEOUT_MS = 6 * 3600000;

let hostModule = null;

const readRunningApps = async () => {
	const nodeApps = await datasetsUtils.readNodeApps();
	const apps = (await DataService.getApplications()).map((application) => { return application.name; }).filter((name) => { return !nodeApps.includes(name.toLowerCase()); });
	const { stdout } = await execa('docker', ['ps', '--format', '{{.Label "com.docker.compose.project"}}']);
	const running = stdout.split('\n').map((line) => { return line.trim().toLowerCase(); });
	return apps.filter((name) => { return running.includes(name.toLowerCase()); });
};

const readShares = async () => {
	const shares = [];
	for (const file of poolUtils.SHARE_FILES) {
		const content = await fs.readFile(path.join(poolUtils.SHARES_CONFIG_DIR, file), 'utf8').catch(() => { return null; });
		for (const [name, section] of Object.entries(content === null ? {} : ini.parse(content))) {
			shares.push({ file, name, path: section.path, isEnabled: (section.available?.toLowerCase() !== 'no') });
		}
	}

	return shares;
};

const compose = async (name, args) => {
	await execa('docker', ['compose', '-p', name, ...args], { cwd: path.join(poolUtils.APPS_DIR, name, appsUtils.COMPOSE_DIR) });
};

const startApps = async (apps) => {
	for (const name of apps) {
		try {
			await compose(name, ['up', '-d']);
		} catch (error) {
			log.error(`Could not start ${name}:`, error);
		}
	}

	hostModule.eventEmitter.emit('configured:updated');
};

const timestamp = () => {
	return new Date().toISOString().replace(/[:.]/g, '-');
};

const restore = async (peerId, apps) => {
	hostModule.eventEmitter.emit('host:samba:hold', false);
	await startApps(apps);
	try {
		await hostModule.getPlugin('peer').call(peerId, 'switchOver:state', { apps: [] });
	} catch (error) {
		log.warn('Could not tell the other node the switch-over was called off:', error);
	}
};

const prepare = async (job, peerId) => {
	const { peers } = await DataService.getConfiguration();
	const peer = (peers || []).find((entry) => { return entry.id === peerId; });
	if (!peer) {
		throw new Error('That node is not adopted.');
	}

	const name = (peer.name || peer.address);
	const targets = ((await DataService.getConfiguration()).replicationTargets || []).filter((target) => { return target.nodeId === peerId; }).map((target) => { return target.dataset; });
	const apps = await readRunningApps();
	const shares = (await readShares()).filter((share) => { return share.isEnabled; });
	const mountpoints = await datasetsUtils.readMountpoints();
	const appDatasets = apps.map((app) => { return `${poolUtils.APPS_DATASET}/${app}`; }).filter((dataset) => { return mountpoints.some((entry) => { return entry.name === dataset; }); });
	const requiredDatasets = [...new Set([...appDatasets, ...shares.map((share) => { return datasetsUtils.datasetOf(mountpoints, share.path); }).filter((dataset) => { return poolUtils.REPLICATED_PARENTS.some((parent) => { return dataset?.startsWith(`${parent}/`); }); })])];
	const missing = requiredDatasets.filter((dataset) => { return !targets.includes(dataset); });
	if (missing.length) {
		throw new Error(`${missing.join(', ')} ${(missing.length === 1 ? 'is' : 'are')} not replicated to ${name}. Turn replication on for ${(missing.length === 1 ? 'it' : 'them')} first.`);
	}

	const datasets = targets.filter((dataset) => { return mountpoints.some((entry) => { return entry.name === dataset; }); });
	await hostModule.getPlugin('peer').call(peerId, 'switchOver:state', { apps });
	try {
		await hostModule.updateJobProgress(job, 'Stopping apps...');
		for (const app of apps) {
			await compose(app, ['stop']);
		}

		await hostModule.updateJobProgress(job, 'Stopping file sharing...');
		hostModule.eventEmitter.emit('host:samba:hold', true);
		await execa('systemctl', ['stop', 'smbd.service']);
		if (datasets.length) {
			const snapshot = `${poolUtils.SWITCH_OVER_SNAPSHOT_PREFIX}${timestamp()}`;
			await hostModule.updateJobProgress(job, 'Taking a final snapshot...');
			await execa('zfs', ['snapshot', ...datasets.map((dataset) => { return `${dataset}@${snapshot}`; })]);
		}

		for (const dataset of datasets) {
			await hostModule.updateJobProgress(job, `Replicating ${dataset} to ${name}...`);
			await hostModule.getPlugin('replication').replicateNow(dataset, peerId, REPLICATION_TIMEOUT_MS);
		}
	} catch (error) {
		log.warn(`Switching over to ${name} failed; starting the apps and file sharing here again:`, error);
		await restore(peerId, apps);
		throw error;
	}

	return async () => {
		await restore(peerId, apps);
	};
};

const receiveState = async (peer, payload) => {
	if (await virtualIpUtils.holdsVirtualIp()) {
		return { status: 'failed', message: 'This node already holds the virtual IP.' };
	}

	const apps = (Array.isArray(payload?.apps) ? payload.apps : []).filter((app) => { return typeof app === 'string'; });
	await DataService.setConfiguration(STATE_KEY, { from: peer.id, apps });
	return { status: 'ok' };
};

const resume = async () => {
	const state = (await DataService.getConfiguration())[STATE_KEY];
	if (!state) {
		return;
	}

	await DataService.setConfiguration(STATE_KEY, null);
	log.info(`Starting the ${state.apps.length} apps that ran before the switch-over.`);
	const mountpoints = await datasetsUtils.readMountpoints();
	await startApps(state.apps.filter((app) => { return mountpoints.some((dataset) => { return dataset.name === `${poolUtils.APPS_DATASET}/${app}`; }); }));
};

const register = (module) => {
	hostModule = module;
	module.eventEmitter.on('cluster:settings:applied', () => {
		resume().catch((error) => { log.error('Could not finish the switch-over:', error); });
	});
};

export default {
	name: 'switch_over',
	register,
	prepare,
	receiveState
};

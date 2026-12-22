import { promises as fs } from 'fs';
import path from 'path';
import { execa } from 'execa';
import ini from 'ini';
import DataService from '../../database/data_service.js';
import * as discovery from './discovery.js';
import * as virtualIpUtils from '../../utils/virtual_ip.js';
import * as datasetsUtils from '../../utils/datasets.js';
import * as poolUtils from '../../utils/pool.js';
import * as appsUtils from '../../utils/apps.js';
import * as coreAppsUtils from '../../utils/core_apps.js';
import { createLog } from '../../utils/log.js';

const log = createLog('host:switch_over');

const STATE_KEY = 'switchOverState';
const RUNNING_APPS_KEY = 'runningApps';
const KEPT_KEY = 'switchOverKept';
const UNFINISHED_KEY = 'switchOverUnfinished';
const ONGOING_KEY = 'switchOverOngoing';
const RESTARTED_MESSAGE = 'The node holding the virtual IP restarted, so the virtual IP was not handed over. Try again.';
const RUNNING_APPS_SETTLE_MS = 30000;
const STANDBY_CHECK_INTERVAL_MS = 60000;
const DOCKER_CHECK_INTERVAL_MS = 5000;
const REPLICATION_TIMEOUT_MS = 6 * 3600000;

let hostModule = null;
let isHolder = null;
let runningAppsTimer = null;
let isStoppingApps = false;
let resumesInProgress = 0;
let isInterruptionChecked = false;
let isStopping = false;
const failingStops = new Set();

const readApps = async (listOptions = []) => {
	const nodeApps = await datasetsUtils.readNodeApps();
	const apps = (await DataService.getApplications()).map((application) => { return application.name; }).filter((name) => { return !nodeApps.includes(name.toLowerCase()); });
	const { stdout } = await execa('docker', ['ps', ...listOptions, '--format', '{{.Label "com.docker.compose.project"}}']);
	const projects = stdout.split('\n').map((line) => { return line.trim().toLowerCase(); });
	return apps.filter((name) => { return projects.includes(name.toLowerCase()); });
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

const enableShares = async (shares) => {
	for (const file of poolUtils.SHARE_FILES) {
		const names = shares.filter((share) => { return share.file === file; }).map((share) => { return share.name; });
		if (!names.length) {
			continue;
		}

		const sharesFile = path.join(poolUtils.SHARES_CONFIG_DIR, file);
		const sections = ini.parse(await fs.readFile(sharesFile, 'utf8'));
		for (const name of names) {
			delete sections[name]?.available;
		}

		await fs.writeFile(sharesFile, ini.stringify(sections), 'utf8');
	}

	await execa('smbcontrol', ['all', 'reload-config'], { reject: false });
	hostModule.eventEmitter.emit('shares:updated');
};

const compose = async (name, args) => {
	await execa('docker', ['compose', '-p', name, ...args], { cwd: path.join(poolUtils.APPS_DIR, name, appsUtils.COMPOSE_DIR) });
};

const waitForDocker = async () => {
	let isWaiting = false;
	while (isHolder && !isStopping) {
		const { exitCode } = await execa('docker', ['ps', '-q'], { reject: false });
		if (exitCode === 0) {
			if (isWaiting) {
				log.info('Docker is running; starting the apps.');
			}

			break;
		}

		if (!isWaiting) {
			isWaiting = true;
			log.warn('Docker is not running yet; the apps start as soon as it is.');
		}

		await new Promise((resolve) => { setTimeout(resolve, DOCKER_CHECK_INTERVAL_MS); });
	}

	return isHolder && !isStopping;
};

const pullImages = async (name) => {
	try {
		await compose(name, ['pull']);
	} catch (error) {
		log.warn(`Could not download the latest images of ${name}; using the ones already on this node:`, error);
	}
};

const startApps = async (apps, appsToPull = []) => {
	for (const name of apps) {
		if (appsToPull.includes(name)) {
			await pullImages(name);
			if (!isHolder) {
				return;
			}
		}

		try {
			await compose(name, ['up', '-d']);
		} catch (error) {
			log.error(`Could not start ${name}:`, error);
		}
	}

	hostModule.eventEmitter.emit('configured:updated');
};

const createStoppedApps = async (apps) => {
	for (const name of apps) {
		await pullImages(name);
		if (!isHolder) {
			return;
		}

		try {
			await compose(name, ['create']);
		} catch (error) {
			log.error(`Could not prepare ${name}, which is stopped:`, error);
		}
	}
};

const timestamp = () => {
	return new Date().toISOString().replace(/[:.]/g, '-');
};

const restore = async (peerId, apps) => {
	if (isStopping) {
		return;
	}

	await DataService.setConfiguration(KEPT_KEY, null);
	hostModule.eventEmitter.emit('host:samba:hold', false);
	await startApps(apps);
	if (!isStopping) {
		await DataService.setConfiguration(ONGOING_KEY, null);
	}

	try {
		await hostModule.getPlugin('peer').call(peerId, 'switchOver:state', { apps: null });
	} catch (error) {
		log.warn('Could not tell the other node the switch-over was called off:', error);
	}
};

const cancel = async (message) => {
	const ongoing = (await DataService.getConfiguration())[ONGOING_KEY];
	if (!ongoing) {
		return;
	}

	await restore(ongoing.peerId, ongoing.apps);
	if (!ongoing.isRequested) {
		await hostModule.addJob('host:network:virtualIp:handover:failed', { config: { message } });
		return;
	}

	try {
		await hostModule.getPlugin('peer').call(ongoing.peerId, 'virtualIp:handover:failed', { message });
	} catch (error) {
		log.warn('Could not tell the other node that the virtual IP was not handed over:', error);
	}
};

const cancelInterrupted = async () => {
	hostModule.eventEmitter.emit('host:network:virtualIp:moving:updated', false);
	await cancel(RESTARTED_MESSAGE);
};

const prepare = async (job, peerId) => {
	const { peers, [ONGOING_KEY]: interrupted } = await DataService.getConfiguration();
	if (resumesInProgress || interrupted) {
		throw new Error('The apps are still starting on this node. Try again in a few minutes.');
	}

	isInterruptionChecked = true;
	const peer = (peers || []).find((entry) => { return entry.id === peerId; });
	if (!peer) {
		throw new Error('That node is not adopted.');
	}

	const name = (peer.name || peer.address);
	const targets = (await hostModule.getPlugin('replication').readTargets()).filter((target) => { return target.nodeId === peerId; }).map((target) => { return target.dataset; });
	const apps = await readApps();
	const mountpoints = await datasetsUtils.readMountpoints();
	const replicatedApps = apps.filter((app) => { return targets.includes(`${poolUtils.APPS_DATASET}/${app}`); });
	const keptApps = apps.filter((app) => { return !replicatedApps.includes(app); });
	const keptShares = (await readShares()).filter((share) => { return share.isEnabled && !targets.includes(datasetsUtils.datasetOf(mountpoints, share.path)); }).map(({ file, name }) => { return { file, name }; });
	const datasets = targets.filter((dataset) => { return mountpoints.some((entry) => { return entry.name === dataset; }); });
	await hostModule.getPlugin('peer').call(peerId, 'switchOver:state', { apps: replicatedApps });
	try {
		if (!await DataService.setConfiguration(ONGOING_KEY, { peerId, apps, isRequested: Boolean(job.data.config.isRequested) }) || !await DataService.setConfiguration(KEPT_KEY, { apps: keptApps, shares: keptShares })) {
			throw new Error('The change could not be saved. Try again.');
		}

		await hostModule.updateJobProgress(job, 'Stopping apps...');
		for (const app of apps) {
			await compose(app, ['down', '--remove-orphans']);
		}

		await hostModule.updateJobProgress(job, 'Stopping folders and backup disks...');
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
		log.warn(`Switching over to ${name} failed; starting the apps, folders and backup disks here again:`, error);
		await restore(peerId, apps);
		throw error;
	}

	return async () => {
		await restore(peerId, apps);
	};
};

const readAppNames = (apps) => {
	return (Array.isArray(apps) ? apps : []).filter((app) => { return typeof app === 'string'; });
};

const receiveState = async (peer, payload) => {
	if (await virtualIpUtils.holdsVirtualIp()) {
		return { status: 'failed', message: 'This node already holds the virtual IP.' };
	}

	await DataService.setConfiguration(STATE_KEY, (Array.isArray(payload?.apps) ? { from: peer.id, apps: readAppNames(payload.apps) } : null));
	return { status: 'ok' };
};

const bringUp = async ({ apps: receivedApps, kept }) => {
	const apps = [...new Set([...receivedApps, ...(kept?.apps || [])])];
	await hostModule.getPlugin('replication').waitForPromotion();
	if (kept?.shares?.length) {
		try {
			await enableShares(kept.shares);
		} catch (error) {
			log.error('Could not turn on the shares that stayed on this node:', error);
		}
	}

	if (!await waitForDocker()) {
		return;
	}

	const mountpoints = await datasetsUtils.readMountpoints();
	const isAvailable = (app) => { return mountpoints.some((dataset) => { return dataset.name === `${poolUtils.APPS_DATASET}/${app}`; }); };
	const available = apps.filter(isAvailable);
	await DataService.setConfiguration(RUNNING_APPS_KEY, available);
	log.info(`Starting the ${available.length} apps that ran before the switch-over.`);
	await startApps(available, available.filter((name) => { return !kept?.apps?.includes(name); }));
	const runningApps = await readApps();
	const nodeApps = await datasetsUtils.readNodeApps();
	const stopped = (await DataService.getApplications()).map((application) => { return application.name; }).filter((name) => { return !nodeApps.includes(name.toLowerCase()) && !available.includes(name) && !runningApps.includes(name) && isAvailable(name); });
	await createStoppedApps(stopped);
};

const resumeApps = async () => {
	if (isHolder) {
		return;
	}

	isInterruptionChecked = true;
	const configuration = await DataService.getConfiguration();
	const receivedApps = (configuration[STATE_KEY]?.apps ?? configuration[RUNNING_APPS_KEY]);
	const kept = configuration[KEPT_KEY];
	isHolder = true;
	if (configuration[ONGOING_KEY] && !configuration[STATE_KEY]) {
		await DataService.setConfiguration(virtualIpUtils.TAKEOVER_KEY, null);
		if (await waitForDocker()) {
			await cancelInterrupted();
		}

		return;
	}

	await hostModule.getPlugin('replication').waitForPromotion();
	if (!receivedApps && !kept) {
		await DataService.setConfiguration(virtualIpUtils.TAKEOVER_KEY, null);
		return;
	}

	const unfinished = { apps: (receivedApps || []), kept: (kept || null) };
	await DataService.setConfiguration(UNFINISHED_KEY, unfinished);
	await DataService.setConfiguration(virtualIpUtils.TAKEOVER_KEY, null);
	await DataService.setConfiguration(STATE_KEY, null);
	await DataService.setConfiguration(KEPT_KEY, null);
	await bringUp(unfinished);
};

const continueUnfinished = async () => {
	const { [UNFINISHED_KEY]: unfinished, [ONGOING_KEY]: interrupted } = await DataService.getConfiguration();
	if (interrupted) {
		await cancelInterrupted();
	} else if (unfinished) {
		await bringUp(unfinished);
	}
};

const resume = async (run) => {
	resumesInProgress += 1;
	try {
		await run();
	} finally {
		if (resumesInProgress === 1 && !isStopping) {
			await DataService.setConfiguration(UNFINISHED_KEY, null);
		}

		resumesInProgress -= 1;
		scheduleTracking();
	}
};

const checkInterruption = async () => {
	if (isInterruptionChecked || !isHolder) {
		return;
	}

	isInterruptionChecked = true;
	try {
		await readApps();
	} catch (error) {
		isInterruptionChecked = false;
		return;
	}

	try {
		await resume(continueUnfinished);
	} catch (error) {
		log.error('Could not finish the switch-over that was interrupted:', error);
	}
};

const isShuttingDown = async () => {
	const { stdout } = await execa('systemctl', ['is-system-running'], { reject: false });
	return stdout.trim().toLowerCase() === 'stopping';
};

const trackRunningApps = async () => {
	if (resumesInProgress || !isHolder || !await virtualIpUtils.holdsVirtualIp() || await isShuttingDown()) {
		return;
	}

	const apps = (await readApps()).sort();
	const known = (await DataService.getConfiguration())[RUNNING_APPS_KEY];
	if (JSON.stringify(apps) !== JSON.stringify(known) && await DataService.setConfiguration(RUNNING_APPS_KEY, apps)) {
		hostModule.eventEmitter.emit('switchOver:apps:updated');
	}
};

const scheduleTracking = () => {
	if (runningAppsTimer) {
		return;
	}

	runningAppsTimer = setTimeout(() => {
		runningAppsTimer = null;
		trackRunningApps().catch((error) => { log.warn('Could not read which apps are running:', error); });
	}, RUNNING_APPS_SETTLE_MS);
};

const buildPayload = async () => {
	const apps = (await DataService.getConfiguration())[RUNNING_APPS_KEY];
	return (apps ? { apps } : null);
};

const receive = async (peer, payload) => {
	if (!await DataService.setConfiguration(RUNNING_APPS_KEY, readAppNames(payload?.apps))) {
		log.warn(`Could not keep which apps run on ${peer.name || peer.address}.`);
		return { status: 'failed', message: 'The running apps could not be kept.' };
	}

	return { status: 'ok' };
};

const followVirtualIp = async () => {
	const { virtualIp } = await DataService.getConfiguration();
	if (virtualIp?.address && !await virtualIpUtils.holdsVirtualIp()) {
		isHolder = false;
		await DataService.setConfiguration(ONGOING_KEY, null);
	}
};

const isStandby = async () => {
	const { virtualIp } = await DataService.getConfiguration();
	const isHeldElsewhere = discovery.discover().some((node) => { return node.holdsVirtualIp && node.virtualIp === virtualIp?.address; });
	return isHeldElsewhere && !await virtualIpUtils.holdsVirtualIp();
};

const stopStandbyApps = async () => {
	if (isStoppingApps) {
		return;
	}

	isStoppingApps = true;
	try {
		if (!await isStandby()) {
			return;
		}

		if ((await DataService.getConfiguration())[ONGOING_KEY]) {
			await DataService.setConfiguration(ONGOING_KEY, null);
		}

		const nodeApps = await datasetsUtils.readNodeApps();
		if (!coreAppsUtils.getCoreApps().every((name) => { return nodeApps.includes(name); })) {
			return;
		}

		for (const name of await readApps(['-a'])) {
			if (!await isStandby()) {
				return;
			}

			try {
				await compose(name, ['down', '--remove-orphans']);
				failingStops.delete(name);
				log.info(`Stopped ${name}: another node holds the virtual IP and runs the apps.`);
			} catch (error) {
				if (!failingStops.has(name)) {
					failingStops.add(name);
					log.warn(`Could not stop ${name} on this node, which does not hold the virtual IP:`, error);
				}
			}
		}
	} catch (error) {
		log.warn('Could not check which apps to stop on this node:', error);
	} finally {
		isStoppingApps = false;
	}
};

const register = (module) => {
	hostModule = module;
	virtualIpUtils.alreadyHeldVirtualIp().then((holds) => { isHolder = holds; });
	module.eventEmitter
		.on('host:network:virtualIp:updated', () => {
			followVirtualIp();
		})
		.on('cluster:settings:applied', () => {
			resume(resumeApps).catch((error) => { log.error('Could not finish the switch-over:', error); });
		})
		.on('api:shutdown', () => {
			isStopping = true;
		})
		.on('app:containers:fetched', () => {
			checkInterruption();
			scheduleTracking();
		})
		.on('host:discovery:updated', () => {
			stopStandbyApps();
		});
};

export default {
	name: 'switch_over',
	register,
	prepare,
	cancel,
	receiveState,
	buildPayload,
	receive,
	pollers: [
		{ run: stopStandbyApps, interval: STANDBY_CHECK_INTERVAL_MS, keepAlive: true }
	]
};

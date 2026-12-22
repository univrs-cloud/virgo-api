import crypto from 'crypto';
import { promises as fs } from 'fs';
import path from 'path';
import DataService from '../../database/data_service.js';
import * as discovery from './discovery.js';
import * as virtualIpUtils from '../../utils/virtual_ip.js';
import * as atomicFileUtils from '../../utils/atomic_file.js';
import * as poolUtils from '../../utils/pool.js';
import * as externalPeersUtils from '../../utils/external_peers.js';
import { createLog } from '../../utils/log.js';

const log = createLog('host:cluster_state');

const LOCAL_KINDS = ['users', 'cluster_settings', 'snapshot_rules', 'replication', 'switch_over', 'shortcuts'];
const EXTERNAL_KINDS = ['users', 'cluster_settings', 'shortcuts'];
const LABELS = {
	users: 'the users',
	cluster_settings: 'the apps, share settings and icons',
	snapshot_rules: 'the snapshot rules',
	replication: 'the replication settings',
	switch_over: 'the list of running apps',
	shortcuts: 'the cluster shortcuts'
};
const RECORD_PATH = path.join(poolUtils.NODE_CONFIG_DIR, 'cluster_state.json');
const DIGESTS_FILE = 'digests.json';
const PLUGINS_RETRY_MS = 100;

let hostModule = null;
let lock = Promise.resolve();
let isRefreshQueued = false;
let wasHolder = null;
let followedHolder = null;
let notifiedVersion = null;
const unnotified = new Set();
const unreachablePeers = new Set();
const catchingUp = new Set();
const notifiedExternals = new Map();
const unreachableExternals = new Set();
const pulls = new Map();

const exclusive = (task) => {
	const run = lock.then(task);
	lock = run.catch(() => {});
	return run;
};

const digestOf = (value) => {
	return crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
};

const fingerprint = (kinds, digests) => {
	return digestOf(kinds.map((kind) => { return digests?.[kind] || ''; }));
};

const readVersion = (value) => {
	const readCount = (count) => { return (Number.isInteger(count) && count >= 0 ? count : 0); };
	return { term: readCount(value?.term), index: readCount(value?.index) };
};

const compareVersions = (first, second) => {
	return (first.term - second.term) || (first.index - second.index);
};

const describeVersion = (version) => {
	return `${version.term}.${version.index}`;
};

const readRecord = async () => {
	try {
		const record = JSON.parse(await fs.readFile(RECORD_PATH, 'utf8'));
		return { version: readVersion(record?.version), digests: record?.digests || {}, payloads: record?.payloads || {} };
	} catch (error) {
		return { version: readVersion(null), digests: {}, payloads: {} };
	}
};

const writeRecord = async (record) => {
	await atomicFileUtils.writeFileAtomic(RECORD_PATH, `${JSON.stringify(record, null, '\t')}\n`);
};

const kindsFor = (isExternal) => {
	return (isExternal ? EXTERNAL_KINDS : LOCAL_KINDS);
};

const buildPayloads = async (isExternal) => {
	const payloads = {};
	for (const kind of kindsFor(isExternal)) {
		payloads[kind] = await hostModule.getPlugin(kind).buildPayload({ isExternal });
	}

	return payloads;
};

const digestsOf = (payloads) => {
	return Object.fromEntries(Object.entries(payloads).map(([kind, payload]) => { return [kind, (payload === null ? '' : digestOf(payload))]; }));
};

const changedPayloads = (kinds, digests, payloads, held) => {
	return Object.fromEntries(kinds.filter((kind) => { return digests[kind] && digests[kind] !== held?.[kind]; }).map((kind) => { return [kind, payloads[kind]]; }));
};

const call = (peerId, event, payload) => {
	return hostModule.getPlugin('peer').call(peerId, event, payload);
};

const readVisiblePeers = async () => {
	const { peers } = await DataService.getConfiguration();
	const visible = discovery.discover();
	return (peers || []).filter((peer) => { return visible.some((node) => { return node.id === peer.id; }); });
};

const findHolder = async () => {
	const { peers } = await DataService.getConfiguration();
	const holders = discovery.discover().filter((node) => { return node.holdsVirtualIp; });
	return (holders.length === 1 ? (peers || []).find((peer) => { return peer.id === holders[0].id; }) : null) || null;
};

const take = async (peer, isExternal, held, answer) => {
	const digests = answer?.digests || {};
	const payloads = answer?.payloads || {};
	const next = { digests: { ...held.digests }, payloads: { ...held.payloads } };
	const taken = [];
	for (const kind of kindsFor(isExternal)) {
		const digest = String(digests[kind] || '');
		if (!Object.hasOwn(payloads, kind)) {
			if (!digest) {
				next.digests[kind] = '';
				next.payloads[kind] = null;
			}

			continue;
		}

		const plugin = hostModule.getPlugin(kind);
		const result = await (isExternal ? plugin.keep(peer, payloads[kind]) : plugin.receive(peer, payloads[kind]));
		if (result?.status === 'ok') {
			next.digests[kind] = digest;
			next.payloads[kind] = payloads[kind];
			taken.push(LABELS[kind]);
		}
	}

	if (taken.length) {
		log.info(`Took ${taken.join(', ')} from ${peer.name || peer.address}.`);
	}

	const isComplete = kindsFor(isExternal).every((kind) => { return (next.digests[kind] || '') === String(digests[kind] || ''); });
	return { ...next, isComplete };
};

const takeFrom = async (peer, { isFromHolder }) => {
	const record = await readRecord();
	const answer = await call(peer.id, 'cluster:state:pull', { version: record.version, digests: record.digests });
	if (isFromHolder && !answer?.isHolder) {
		return false;
	}

	if (answer?.isBehind) {
		return true;
	}

	const next = await take(peer, false, record, answer);
	const updated = { version: (next.isComplete ? readVersion(answer?.version) : record.version), digests: next.digests, payloads: next.payloads };
	if (JSON.stringify(updated) !== JSON.stringify(record)) {
		await writeRecord(updated);
	}

	return next.isComplete;
};

const catchUpFrom = async (peer, version = null) => {
	if (version && compareVersions((await readRecord()).version, version) >= 0) {
		return;
	}

	await takeFrom(peer, { isFromHolder: false });
	hostModule.eventEmitter.emit('cluster:state:adopted');
};

const askVersions = async () => {
	const versions = [];
	for (const peer of await readVisiblePeers()) {
		try {
			versions.push({ peer, version: readVersion((await call(peer.id, 'cluster:state:version')).version) });
		} catch (error) {
			log.warn(`Could not ask ${peer.name || peer.address} which cluster settings it has:`, error);
		}
	}

	return versions;
};

const takeOver = async () => {
	const versions = await askVersions();
	const record = await readRecord();
	const newest = versions.filter((entry) => { return compareVersions(entry.version, record.version) > 0; }).sort((first, second) => { return compareVersions(second.version, first.version); })[0];
	if (newest) {
		log.info(`Taking the newest cluster settings from ${newest.peer.name || newest.peer.address} before serving them.`);
		await catchUpFrom(newest.peer);
	}

	const current = await readRecord();
	const term = Math.max(current.version.term, ...versions.map((entry) => { return entry.version.term; })) + 1;
	await writeRecord({ ...current, version: { term, index: 0 } });
	notifiedVersion = describeVersion({ term, index: 0 });
};

const notifyPeers = async (record) => {
	if (catchingUp.size) {
		return;
	}

	const version = describeVersion(record.version);
	if (notifiedVersion !== version) {
		notifiedVersion = version;
		(await readVisiblePeers()).forEach((peer) => { unnotified.add(peer.id); });
	}

	for (const peer of (await readVisiblePeers()).filter((entry) => { return unnotified.has(entry.id); })) {
		try {
			const answer = await call(peer.id, 'cluster:state:changed', { version: record.version, state: fingerprint(LOCAL_KINDS, record.digests) });
			unnotified.delete(peer.id);
			unreachablePeers.delete(peer.id);
			if (compareVersions(readVersion(answer?.version), record.version) > 0) {
				await catchUpFrom(peer, readVersion(answer.version));
			}
		} catch (error) {
			if (!unreachablePeers.has(peer.id)) {
				log.warn(`Could not tell ${peer.name || peer.address} that the cluster settings changed:`, error);
			}

			unreachablePeers.add(peer.id);
		}
	}
};

const notifyExternals = async () => {
	const { externalPeers } = await DataService.getConfiguration();
	const recipients = (externalPeers || []).filter((peer) => { return peer.role === 'recipient'; });
	if (!recipients.length) {
		return;
	}

	const state = fingerprint(EXTERNAL_KINDS, digestsOf(await buildPayloads(true)));
	for (const peer of recipients.filter((entry) => { return notifiedExternals.get(entry.id) !== state; })) {
		try {
			await call(peer.id, 'cluster:state:changed', { state });
			notifiedExternals.set(peer.id, state);
			unreachableExternals.delete(peer.id);
		} catch (error) {
			if (!unreachableExternals.has(peer.id)) {
				log.warn(`Could not tell ${peer.name || peer.address} that the cluster settings changed:`, error);
			}

			unreachableExternals.add(peer.id);
		}
	}
};

const publish = async () => {
	const record = await readRecord();
	if (notifiedVersion === null) {
		notifiedVersion = describeVersion(record.version);
	}

	const payloads = await buildPayloads(false);
	const digests = digestsOf(payloads);
	const current = (fingerprint(LOCAL_KINDS, digests) === fingerprint(LOCAL_KINDS, record.digests) ? record : { version: { term: record.version.term, index: record.version.index + 1 }, digests, payloads });
	if (current !== record) {
		await writeRecord(current);
	}

	await notifyPeers(current);
	await notifyExternals();
};

const followHolder = async () => {
	const holder = await findHolder();
	if (!holder) {
		followedHolder = null;
		return;
	}

	if (followedHolder === holder.id) {
		return;
	}

	if (await takeFrom(holder, { isFromHolder: true })) {
		followedHolder = holder.id;
	}
};

const isReady = () => {
	return [...LOCAL_KINDS, 'peer'].every((name) => { return hostModule.getPlugin(name); });
};

const hasPool = async () => {
	return fs.access(poolUtils.NODE_CONFIG_DIR).then(() => { return true; }, () => { return false; });
};

const refresh = () => {
	if (!isReady() || isRefreshQueued) {
		return;
	}

	isRefreshQueued = true;
	exclusive(async () => {
		isRefreshQueued = false;
		if (!await hasPool()) {
			return;
		}

		wasHolder ??= await virtualIpUtils.alreadyHeldVirtualIp();
		const holds = await virtualIpUtils.holdsVirtualIp();
		if (holds && !wasHolder) {
			await takeOver();
		}

		wasHolder = holds;
		if (holds) {
			followedHolder = null;
			await publish();
		} else {
			notifiedVersion = null;
			unnotified.clear();
			notifiedExternals.clear();
			await followHolder();
		}
	}).catch((error) => {
		log.warn('Could not bring the cluster settings up to date:', error);
	});
};

const readKept = async (storeId) => {
	try {
		return JSON.parse(await fs.readFile(path.join(poolUtils.REPLICAS_SETTINGS_DIR, storeId, DIGESTS_FILE), 'utf8')) || {};
	} catch (error) {
		return {};
	}
};

const pullFrom = (source, state = null) => {
	const storeId = externalPeersUtils.storeIdOf(source);
	const queued = (pulls.get(storeId) ?? Promise.resolve()).then(async () => {
		const held = await readKept(storeId);
		if (state && fingerprint(EXTERNAL_KINDS, held) === state) {
			return;
		}

		const answer = await call(source.id, 'cluster:state:pull', { digests: held });
		if (!answer?.isHolder) {
			return;
		}

		const claimed = await hostModule.getPlugin('peer').claimStore(source.id, answer.clusterIds);
		if (!claimed) {
			return;
		}

		if (externalPeersUtils.storeIdOf(claimed) !== storeId) {
			pullFrom(claimed);
			return;
		}

		const kept = await take(source, true, { digests: held, payloads: {} }, answer);
		await fs.mkdir(path.join(poolUtils.REPLICAS_SETTINGS_DIR, storeId), { recursive: true, mode: 0o700 });
		await atomicFileUtils.writeFileAtomic(path.join(poolUtils.REPLICAS_SETTINGS_DIR, storeId, DIGESTS_FILE), `${JSON.stringify(kept.digests, null, '\t')}\n`);
	}).catch((error) => {
		log.warn(`Could not take the cluster settings from ${source.name || source.address}:`, error);
	});
	pulls.set(storeId, queued);
	return queued;
};

const pullFromSources = async () => {
	try {
		const { externalPeers } = await DataService.getConfiguration();
		for (const source of (externalPeers || []).filter((peer) => { return peer.role === 'source'; })) {
			pullFrom(source);
		}
	} catch (error) {
		log.warn('Could not check the cluster settings of the linked nodes:', error);
	}
};

const serve = async (peer, isExternal, payload) => {
	const isHolder = await virtualIpUtils.holdsVirtualIp();
	if (isExternal) {
		if (!isHolder) {
			return { status: 'ok', isHolder };
		}

		const payloads = await buildPayloads(true);
		const digests = digestsOf(payloads);
		const clusterIds = await hostModule.getPlugin('peer').readClusterIds(peer.id);
		return { status: 'ok', isHolder, clusterIds, digests, payloads: changedPayloads(EXTERNAL_KINDS, digests, payloads, payload?.digests) };
	}

	const record = await readRecord();
	if (isHolder && compareVersions(readVersion(payload?.version), record.version) > 0) {
		unnotified.add(peer.id);
		if (!catchingUp.has(peer.id)) {
			catchingUp.add(peer.id);
			exclusive(() => { return catchUpFrom(peer, readVersion(payload.version)); }).catch((error) => {
				log.warn(`Could not take the newer cluster settings from ${peer.name || peer.address}:`, error);
			}).finally(() => {
				catchingUp.delete(peer.id);
				refresh();
			});
		}

		return { status: 'ok', isHolder, isBehind: true };
	}

	return { status: 'ok', isHolder, version: record.version, digests: record.digests, payloads: changedPayloads(LOCAL_KINDS, record.digests, record.payloads, payload?.digests) };
};

const currentVersion = async () => {
	return { status: 'ok', version: (await readRecord()).version };
};

const changed = async (peer, isExternal, payload) => {
	if (isExternal) {
		if (fingerprint(EXTERNAL_KINDS, await readKept(externalPeersUtils.storeIdOf(peer))) !== payload?.state) {
			pullFrom(peer, payload?.state);
		}

		return { status: 'ok' };
	}

	const record = await readRecord();
	const version = readVersion(payload?.version);
	if (await virtualIpUtils.holdsVirtualIp() || compareVersions(record.version, version) > 0) {
		return { status: 'ok', version: record.version };
	}

	exclusive(async () => {
		const current = await readRecord();
		if (fingerprint(LOCAL_KINDS, current.digests) !== payload?.state) {
			if (!await takeFrom(peer, { isFromHolder: true })) {
				followedHolder = null;
			}
		} else if (compareVersions(version, current.version) > 0) {
			await writeRecord({ ...current, version });
		}
	}).catch((error) => {
		followedHolder = null;
		log.warn(`Could not take the cluster settings from ${peer.name || peer.address}:`, error);
	});
	return { status: 'ok', version: record.version };
};

const start = () => {
	if (!isReady()) {
		setTimeout(start, PLUGINS_RETRY_MS);
		return;
	}

	refresh();
	pullFromSources();
};

const register = (module) => {
	hostModule = module;
	start();
	module.eventEmitter
		.on('users:file:updated', () => {
			refresh();
		})
		.on('configured:updated', () => {
			refresh();
		})
		.on('shares:updated', () => {
			refresh();
		})
		.on('replication:members:updated', () => {
			refresh();
		})
		.on('switchOver:apps:updated', () => {
			refresh();
		})
		.on('host:peers:updated', () => {
			refresh();
		})
		.on('host:peers:external:updated', () => {
			refresh();
		})
		.on('host:network:virtualIp:updated', () => {
			refresh();
		})
		.on('host:discovery:updated', () => {
			refresh();
		})
		.on('host:storage:prepared', () => {
			refresh();
			pullFromSources();
		});
};

export default {
	name: 'cluster_state',
	register,
	serve,
	currentVersion,
	changed
};

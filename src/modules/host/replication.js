import { promises as fs } from 'fs';
import path from 'path';
import { execa } from 'execa';
import ini from 'ini';
import DataService from '../../database/data_service.js';
import * as sanoidUtils from '../../utils/sanoid.js';
import * as virtualIpUtils from '../../utils/virtual_ip.js';
import * as datasetsUtils from '../../utils/datasets.js';
import * as poolUtils from '../../utils/pool.js';
import * as nodeIdUtils from '../../utils/node_id.js';
import * as externalPeersUtils from '../../utils/external_peers.js';
import { createLog } from '../../utils/log.js';

const log = createLog('host:replication');

const SSH_CONFIG_PATH = '/etc/virgo-replication/ssh_config';
const NAME_PATTERN = /^[A-Za-z0-9_.:-]+$/;
const SIZE_PATTERN = /\(~ ([0-9.]+) (KB|MB|GB)(?: remaining)?\)/;
const UP_TO_DATE_PATTERN = /no snapshots on source newer than (\S+) on target/;
const MISMATCH_PATTERN = /has no snapshots matching with/;
const SIZE_UNITS = { KB: 1024, MB: 1024 ** 2, GB: 1024 ** 3 };
const CHECK_INTERVAL_MS = 60000;
const CHECK_SCHEDULE_MINUTES = 15;
const CHECK_SCHEDULE_MS = CHECK_SCHEDULE_MINUTES * 60000;
const RETRY_AFTER_FAILURE_MS = 10 * 60000;
const RETRY_AFTER_INTERRUPTION_MS = 3 * 60000;
const SILENCE_LIMIT_MS = 10 * 60000;
const QUEUED_REPORT_MS = 5 * 60000;
const MAX_PARALLEL_SMALL_TRANSFERS = 5;
const MAX_PARALLEL_BIG_TRANSFERS = 1;
const SMALL_TRANSFER_BYTES = 100 * 1024 ** 2;
const BEHIND_AFTER_MS = 24 * 3600000;
const PROGRESS_REPORT_MS = 5000;
const SWITCH_OVER_POLL_MS = 2000;
const SWITCH_OVER_SILENCE_MS = 60000;
const SUMMARY_REFRESH_MS = 5 * 60000;
const SUMMARY_SILENCE_MS = 15 * 60000;

let hostModule = null;
let isHolder = null;
let isPromoting = false;
let checking = false;
let isFullCheckPending = false;
let knownNodeIds = [];
let receivedQueue = Promise.resolve();
let forgetQueue = Promise.resolve();
let following = Promise.resolve();
const pendingCheckKeys = new Set();
const urgentKeys = new Set();
const smallTransfers = { limit: MAX_PARALLEL_SMALL_TRANSFERS, active: 0, waiting: [] };
const bigTransfers = { limit: MAX_PARALLEL_BIG_TRANSFERS, active: 0, waiting: [] };
const transfers = new Map();
const failingTransfers = new Map();
const pulling = new Map();
const failingPulls = new Map();
const newestSnapshots = new Map();
const sentSummaries = new Map();
const unreachableTargets = new Set();

const markReachable = (nodeId, name) => {
	if (unreachableTargets.delete(nodeId)) {
		log.info(`${name} answers again.`);
	}
};

const markUnreachable = (nodeId, message, error) => {
	if (!unreachableTargets.has(nodeId)) {
		unreachableTargets.add(nodeId);
		log.warn(message, error);
	}
};

const markWorking = (failing, key, message) => {
	if (failing.delete(key)) {
		log.info(message);
	}
};

const markFailing = (failing, key, state, ...values) => {
	if (failing.get(key) !== state) {
		failing.set(key, state);
		log.warn(...values);
	}
};

const keyOf = (dataset, nodeId) => {
	return `${dataset}|${nodeId}`;
};

const isReplicableDataset = (dataset) => {
	if (typeof dataset !== 'string') {
		return false;
	}

	const parent = poolUtils.REPLICATED_PARENTS.find((entry) => { return dataset.startsWith(`${entry}/`); });
	const name = (parent ? dataset.slice(parent.length + 1) : '');
	return (Boolean(parent) && NAME_PATTERN.test(name));
};

const readNodes = async () => {
	const { peers, externalPeers } = await DataService.getConfiguration();
	return [
		...(peers || []).map((peer) => { return { ...peer, isExternal: false }; }),
		...(externalPeers || []).map((peer) => { return { ...peer, isExternal: true }; })
	];
};

const readMembers = async () => {
	const { replicationMembers, replicationTargets, replicationRemovedNodes } = await DataService.getConfiguration();
	if (Array.isArray(replicationMembers)) {
		return replicationMembers.filter((member) => { return !(replicationRemovedNodes || []).includes(member.nodeId); });
	}

	const targets = (replicationTargets || []);
	const nodeId = await nodeIdUtils.getNodeId();
	const datasets = [...new Set(targets.map((target) => { return target.dataset; }))];
	return [
		...targets,
		...datasets.map((dataset) => {
			return { dataset, nodeId, enabledAt: Math.min(...targets.filter((target) => { return target.dataset === dataset; }).map((target) => { return target.enabledAt; })) };
		})
	];
};

const saveMembers = async (members) => {
	const isSaved = await DataService.setConfiguration('replicationMembers', members);
	if (isSaved) {
		hostModule.eventEmitter.emit('replication:members:updated');
	}

	return isSaved;
};

const readTargets = async () => {
	const members = await readMembers();
	const nodeId = await nodeIdUtils.getNodeId();
	const nodeIds = (await readNodes()).filter((node) => { return node.role !== 'source'; }).map((node) => { return node.id; });
	const ownDatasets = members.filter((member) => { return member.nodeId === nodeId; }).map((member) => { return member.dataset; });
	return members.filter((member) => { return member.nodeId !== nodeId && nodeIds.includes(member.nodeId) && ownDatasets.includes(member.dataset); });
};

const readRecords = async () => {
	return (await DataService.getConfiguration()).replicationRecords || [];
};

const saveRecord = async (record) => {
	const records = await readRecords();
	await DataService.setConfiguration('replicationRecords', [...records.filter((entry) => { return keyOf(entry.dataset, entry.nodeId) !== keyOf(record.dataset, record.nodeId); }), record]);
};

const readSnapshots = async (dataset) => {
	const { exitCode, stdout: zfsList } = await execa('zfs', ['list', '-t', 'snapshot', '-j', '--json-int', '-o', 'name,creation,createtxg', '-d', '1', dataset], { reject: false });
	if (exitCode !== 0) {
		return [];
	}

	return Object.values(JSON.parse(zfsList || '{}')?.datasets || {}).map((snapshot) => {
		return { name: snapshot.name.slice(snapshot.name.indexOf('@') + 1), createdAt: snapshot.properties?.creation?.value * 1000, transactionGroup: snapshot.properties?.createtxg?.value };
	}).sort((a, b) => { return a.transactionGroup - b.transactionGroup; });
};

const destroySnapshots = async (dataset, snapshots) => {
	const destroyed = new Set();
	for (const snapshot of snapshots) {
		const { exitCode, stderr } = await execa('zfs', ['destroy', '-r', `${dataset}@${snapshot.name}`], { reject: false });
		if (exitCode === 0) {
			destroyed.add(snapshot.name);
		} else {
			log.warn(`Could not remove the old snapshot ${dataset}@${snapshot.name}: ${stderr}`);
		}
	}

	return destroyed;
};

const outdatedSwitchOverSnapshots = (snapshots, records, targets) => {
	const sharedIndexes = targets.map((target) => {
		const record = records.find((entry) => { return entry.nodeId === target.nodeId; });
		return snapshots.findIndex((snapshot) => { return snapshot.name === record?.lastSnapshot; });
	});
	return snapshots.slice(0, -1).filter((snapshot, index) => {
		return snapshot.name.startsWith(poolUtils.SWITCH_OVER_SNAPSHOT_PREFIX)
			&& !records.some((record) => { return record.lastSnapshot === snapshot.name; })
			&& sharedIndexes.every((sharedIndex) => { return sharedIndex > index; });
	});
};

const readNewestSnapshots = async (datasets) => {
	const parents = [...new Set(datasets.map((dataset) => { return dataset.slice(0, dataset.lastIndexOf('/')); }))];
	const newestSnapshotsOfDatasets = new Map();
	if (!parents.length) {
		return newestSnapshotsOfDatasets;
	}

	const { exitCode, stdout: zfsList, stderr } = await execa('zfs', ['list', '-t', 'snapshot', '-j', '--json-int', '-o', 'name,creation,createtxg', '-d', '2', ...parents], { reject: false });
	if (exitCode !== 0) {
		log.warn(`Could not read the snapshots to replicate: ${stderr}`);
		return null;
	}

	Object.values(JSON.parse(zfsList || '{}')?.datasets || {}).forEach((snapshot) => {
		const dataset = snapshot.name.slice(0, snapshot.name.indexOf('@'));
		const entry = { name: snapshot.name.slice(snapshot.name.indexOf('@') + 1), createdAt: snapshot.properties?.creation?.value * 1000, transactionGroup: snapshot.properties?.createtxg?.value };
		if (datasets.includes(dataset) && (newestSnapshotsOfDatasets.get(dataset)?.transactionGroup ?? -1) < entry.transactionGroup) {
			newestSnapshotsOfDatasets.set(dataset, entry);
		}
	});
	return newestSnapshotsOfDatasets;
};

const readProperty = async (dataset, property) => {
	const { exitCode, stdout: zfsGet } = await execa('zfs', ['get', '-j', property, dataset], { reject: false });
	return (exitCode === 0 ? JSON.parse(zfsGet || '{}')?.datasets?.[dataset]?.properties?.[property]?.value ?? null : null);
};

const refreshLists = () => {
	hostModule.eventEmitter.emit('configured:updated');
	hostModule.eventEmitter.emit('shares:updated');
};

const publish = async () => {
	const holdsVirtualIp = await virtualIpUtils.holdsVirtualIp();
	const targets = (holdsVirtualIp ? await readTargets() : []);
	const records = (holdsVirtualIp ? await readRecords() : []);
	const replications = {};
	const pairs = [
		...targets.map((target) => { return { ...target, isEnabled: true }; }),
		...records.filter((record) => { return !targets.some((target) => { return keyOf(target.dataset, target.nodeId) === keyOf(record.dataset, record.nodeId); }); }).map((record) => { return { dataset: record.dataset, nodeId: record.nodeId, isEnabled: false }; })
	];
	for (const pair of pairs) {
		const record = records.find((entry) => { return keyOf(entry.dataset, entry.nodeId) === keyOf(pair.dataset, pair.nodeId); });
		const transfer = (pair.isEnabled ? transfers.get(keyOf(pair.dataset, pair.nodeId)) : null);
		replications[pair.dataset] = [...(replications[pair.dataset] || []), {
			nodeId: pair.nodeId,
			isEnabled: pair.isEnabled,
			state: (transfer?.state || (record?.lastSucceededAt ? 'succeeded' : 'pending')),
			sent: (transfer?.sent ?? null),
			total: (transfer?.total ?? null),
			speed: (transfer?.speed ?? null),
			error: (transfer?.error ?? null),
			lastAttemptAt: (transfer?.lastAttemptAt ?? null),
			nextAttemptAt: (transfer?.nextAttemptAt ? Math.ceil(transfer.nextAttemptAt / CHECK_SCHEDULE_MS) * CHECK_SCHEDULE_MS : null),
			lastSucceededAt: (record?.lastSucceededAt ?? null),
			oldestSnapshotAt: (record?.oldestSnapshotAt ?? null),
			isBehind: Boolean(record?.lastSucceededAt && newestSnapshots.get(pair.dataset)?.createdAt - record.lastSucceededAt > BEHIND_AFTER_MS)
		}];
	}
	hostModule.setState('replications', replications);
	hostModule.emitChanged('host:replications', replications, { audience: 'admin' });
	await sendSummaries(replications);
};

const sendSummaries = async (replications) => {
	const nodes = await readNodes();
	const summaries = new Map(nodes.filter((node) => { return node.role !== 'source'; }).map((node) => { return [node.id, {}]; }));
	for (const [dataset, entries] of Object.entries(replications)) {
		for (const entry of entries) {
			summaries.set(entry.nodeId, { ...(summaries.get(entry.nodeId) || {}), [dataset]: { isEnabled: entry.isEnabled, state: entry.state, isBehind: entry.isBehind, error: entry.error, lastSucceededAt: entry.lastSucceededAt } });
		}
	}

	const now = Date.now();
	summaries.forEach((summary, nodeId) => {
		const body = JSON.stringify(summary);
		const sent = sentSummaries.get(nodeId);
		if (sent?.body === body && (body === '{}' || now - sent.sentAt < SUMMARY_REFRESH_MS)) {
			return;
		}

		const attempt = { body, sentAt: now };
		sentSummaries.set(nodeId, attempt);
		const node = nodes.find((entry) => { return entry.id === nodeId; });
		const name = (node?.name || node?.address || nodeId);
		hostModule.getPlugin('peer').call(nodeId, 'replication:summary', { replications: summary }).then(() => {
			markReachable(nodeId, name);
		}, (error) => {
			if (sentSummaries.get(nodeId) === attempt) {
				sentSummaries.delete(nodeId);
			}

			markUnreachable(nodeId, `Could not tell ${name} how its replications stand:`, error);
		});
	});
};

const withReceived = (task) => {
	const run = receivedQueue.then(task);
	receivedQueue = run.catch(() => {});
	return run;
};

const isMismatched = (entry) => {
	return entry.isEnabled && failingPulls.get(keyOf(entry.dataset, entry.sourceId)) === 'mismatched';
};

const publishReceived = async () => {
	const entries = ((await DataService.getConfiguration()).receivedReplications || []);
	const now = Date.now();
	const receivedReplications = Object.fromEntries(entries.map((entry) => { return [entry.dataset, { ...entry, isDisconnected: now - entry.receivedAt > SUMMARY_SILENCE_MS, isMismatched: isMismatched(entry) }]; }));
	hostModule.setState('receivedReplications', receivedReplications);
	hostModule.emitChanged('host:replications:received', receivedReplications, { audience: 'admin' });
};

const receiveSummary = async (peer, isExternal, payload) => {
	const replications = payload?.replications;
	if (!replications || typeof replications !== 'object') {
		return { status: 'failed', message: 'That is not a replication summary.' };
	}

	const now = Date.now();
	const received = Object.entries(replications).filter(([dataset, entry]) => { return isReplicableDataset(dataset) && entry && typeof entry === 'object'; }).map(([dataset, entry]) => {
		return {
			dataset: localDatasetOf(peer, isExternal, dataset),
			sourceId: peer.id,
			isEnabled: Boolean(entry.isEnabled),
			state: (typeof entry.state === 'string' ? entry.state : null),
			isBehind: Boolean(entry.isBehind),
			error: (typeof entry.error === 'string' ? entry.error : null),
			lastSucceededAt: (Number(entry.lastSucceededAt) || null),
			receivedAt: now
		};
	});
	await withReceived(async () => {
		const kept = ((await DataService.getConfiguration()).receivedReplications || []).filter((entry) => { return entry.sourceId !== peer.id; });
		await DataService.setConfiguration('receivedReplications', [...kept, ...received]);
	});
	await publishReceived();
	return { status: 'ok' };
};

const forgetRemovedNodes = () => {
	forgetQueue = forgetQueue.then(waitForPromotion).then(applyRemovedNodes).catch((error) => {
		log.warn('Could not update replication after the nodes changed:', error);
	});
	return forgetQueue;
};

const applyRemovedNodes = async () => {
	const { peers, externalPeers, replicationRecords, replicationRemovedNodes } = await DataService.getConfiguration();
	if (knownNodeIds.length && !peers && !externalPeers) {
		return;
	}

	const peerIds = [...(peers || []), ...(externalPeers || [])].map((node) => { return node.id; });
	const nodeIds = [...(peers || []), ...(externalPeers || [])].filter((node) => { return node.role !== 'source'; }).map((node) => { return node.id; });
	const storedNodeIds = (replicationRemovedNodes || []);
	const removedNodeIds = [...new Set([...storedNodeIds, ...knownNodeIds.filter((nodeId) => { return !nodeIds.includes(nodeId); })])];
	const stillRemovedNodeIds = removedNodeIds.filter((nodeId) => { return !nodeIds.includes(nodeId); });
	const records = (replicationRecords || []);
	const keptRecords = records.filter((record) => { return nodeIds.includes(record.nodeId); });
	if (removedNodeIds.length && await virtualIpUtils.holdsVirtualIp()) {
		const storedMembers = ((await DataService.getConfiguration()).replicationMembers || await readMembers());
		const keptMembers = storedMembers.filter((member) => { return !removedNodeIds.includes(member.nodeId); });
		if (keptMembers.length !== storedMembers.length && !await saveMembers(keptMembers)) {
			throw new Error('The replication settings could not be saved.');
		}
	}

	if (JSON.stringify(stillRemovedNodeIds) !== JSON.stringify(storedNodeIds) && !await DataService.setConfiguration('replicationRemovedNodes', stillRemovedNodeIds)) {
		throw new Error('The removed nodes could not be saved.');
	}

	knownNodeIds = nodeIds;

	if (keptRecords.length !== records.length) {
		await DataService.setConfiguration('replicationRecords', keptRecords);
	}

	await withReceived(async () => {
		const received = ((await DataService.getConfiguration()).receivedReplications || []);
		const keptReceived = received.filter((entry) => { return peerIds.includes(entry.sourceId); });
		if (keptReceived.length !== received.length) {
			await DataService.setConfiguration('receivedReplications', keptReceived);
		}
	});

	transfers.forEach((transfer, key) => {
		if (!nodeIds.includes(key.slice(key.lastIndexOf('|') + 1))) {
			transfers.delete(key);
		}
	});
	failingTransfers.forEach((state, key) => {
		if (!nodeIds.includes(key.slice(key.lastIndexOf('|') + 1))) {
			failingTransfers.delete(key);
		}
	});
	failingPulls.forEach((state, key) => {
		if (!peerIds.includes(key.slice(key.lastIndexOf('|') + 1))) {
			failingPulls.delete(key);
		}
	});
	sentSummaries.forEach((sent, nodeId) => {
		if (!nodeIds.includes(nodeId)) {
			sentSummaries.delete(nodeId);
		}
	});
	unreachableTargets.forEach((nodeId) => {
		if (!nodeIds.includes(nodeId)) {
			unreachableTargets.delete(nodeId);
		}
	});
	await publish();
	await publishReceived();
};

const estimateSize = async (dataset, fromSnapshot, toSnapshot) => {
	const { exitCode, stdout } = await execa('zfs', ['send', '-nP', ...(fromSnapshot ? ['-I', `@${fromSnapshot}`] : []), `${dataset}@${toSnapshot}`], { reject: false });
	const match = (exitCode === 0 ? stdout.match(/^size\t(\d+)$/m) : null);
	return (match ? Number(match[1]) : null);
};

const request = async (target, node, size = null) => {
	const key = keyOf(target.dataset, target.nodeId);
	const now = Date.now();
	transfers.set(key, { state: 'running', sent: 0, total: 0, lastAttemptAt: now, updatedAt: now });
	await publish();
	try {
		const clusterIds = (node.isExternal ? await hostModule.getPlugin('peer').readClusterIds(node.id) : undefined);
		const { isQueued } = await hostModule.getPlugin('peer').call(target.nodeId, 'replication:pull', { dataset: target.dataset, isUrgent: urgentKeys.has(key), size, clusterIds });
		if (isQueued) {
			transfers.set(key, { state: 'queued', lastAttemptAt: now, updatedAt: Date.now() });
			await publish();
		}
	} catch (error) {
		const destination = (error.address ? `${node.name || node.address} at ${error.address}` : (node.name || node.address));
		markFailing(failingTransfers, key, 'unasked', `Could not ask ${destination} to replicate ${target.dataset}:`, error);
		transfers.set(key, { state: 'failed', error: error.message, lastAttemptAt: now, nextAttemptAt: now + RETRY_AFTER_FAILURE_MS, updatedAt: now });
		await publish();
	}
};

const check = async (targetKey = null) => {
	if (targetKey) {
		pendingCheckKeys.add(targetKey);
	} else {
		isFullCheckPending = true;
	}

	if (checking) {
		return;
	}

	checking = true;
	try {
		while (isFullCheckPending || pendingCheckKeys.size) {
			const checkKeys = (isFullCheckPending ? null : [...pendingCheckKeys]);
			isFullCheckPending = false;
			pendingCheckKeys.clear();
			if (!await virtualIpUtils.holdsVirtualIp()) {
				transfers.clear();
				await publish();
				continue;
			}

			const targets = (await readTargets()).filter((target) => { return !checkKeys || checkKeys.includes(keyOf(target.dataset, target.nodeId)); });
			const records = await readRecords();
			const nodes = await readNodes();
			const datasets = [...new Set(targets.map((target) => { return target.dataset; }))];
			const policies = await sanoidUtils.getPolicies(datasets);
			const newestSnapshotsOfDatasets = await readNewestSnapshots(datasets);
			if (!newestSnapshotsOfDatasets) {
				continue;
			}

			const now = Date.now();
			for (const target of targets) {
				const key = keyOf(target.dataset, target.nodeId);
				const transfer = transfers.get(key);
				const node = nodes.find((entry) => { return entry.id === target.nodeId; });
				if (!node) {
					continue;
				}

				if (['running', 'queued'].includes(transfer?.state)) {
					if (now - transfer.updatedAt > SILENCE_LIMIT_MS) {
						transfers.set(key, { state: 'failed', error: `${node.name || node.address} stopped answering.`, lastAttemptAt: transfer.lastAttemptAt, nextAttemptAt: now + RETRY_AFTER_FAILURE_MS, updatedAt: now });
					}
					continue;
				}

				if (policies[target.dataset] && policies[target.dataset].mode !== 'enabled') {
					transfers.set(key, { state: 'paused', updatedAt: now });
					continue;
				}

				const newest = newestSnapshotsOfDatasets.get(target.dataset);
				newestSnapshots.set(target.dataset, newest);
				const record = records.find((entry) => { return keyOf(entry.dataset, entry.nodeId) === key; });
				if (!newest) {
					transfers.set(key, { state: 'pending', updatedAt: now });
					continue;
				}

				if (record?.lastSnapshot === newest.name) {
					transfers.set(key, { state: 'succeeded', updatedAt: now });
					continue;
				}

				if (!record && newest.createdAt <= target.enabledAt) {
					transfers.set(key, { state: 'pending', updatedAt: now });
					continue;
				}

				if (transfer?.nextAttemptAt > now) {
					continue;
				}

				await request(target, node, await estimateSize(target.dataset, record?.lastSnapshot, newest.name));
			}
			await publish();
		}
	} catch (error) {
		log.warn('Could not check replication:', error);
	} finally {
		checking = false;
	}
};

const restoreRecord = async (dataset, node) => {
	try {
		const { lastSnapshot, oldestSnapshotAt } = await hostModule.getPlugin('peer').call(node.id, 'replication:held', { dataset });
		const snapshot = (await readSnapshots(dataset)).find((entry) => { return entry.name === lastSnapshot; });
		if (snapshot) {
			await saveRecord({ dataset, nodeId: node.id, lastSucceededAt: snapshot.createdAt, lastSnapshot, oldestSnapshotAt: (Number(oldestSnapshotAt) || null) });
		}
	} catch (error) {
		log.warn(`Could not ask ${node.name || node.address} what it already holds of ${dataset}:`, error);
	}
};

const changeMembers = async (dataset, nodeId, isEnabled) => {
	const members = await readMembers();
	const ownId = await nodeIdUtils.getNodeId();
	const others = members.filter((member) => { return member.dataset !== dataset; });
	const current = members.filter((member) => { return member.dataset === dataset; });
	const own = current.find((member) => { return member.nodeId === ownId; });
	const kept = (own ? current.filter((member) => { return ![ownId, nodeId].includes(member.nodeId); }) : []);
	const enabledAt = Date.now();
	const changed = (isEnabled ? [...kept, { dataset, nodeId, enabledAt }] : kept);
	return [...others, ...(changed.length ? [(own ?? { dataset, nodeId: ownId, enabledAt }), ...changed] : [])];
};

const toggleReplication = async (job, module) => {
	const { dataset, nodeId } = job.data.config;
	const isEnabled = (job.data.config.isEnabled === true);
	if (!await virtualIpUtils.holdsVirtualIp()) {
		throw new Error('Replication can only be changed on the node holding the virtual IP.');
	}

	if (!isReplicableDataset(dataset) || (dataset.startsWith(`${poolUtils.APPS_DATASET}/`) && await datasetsUtils.isNodeApp(dataset.slice(poolUtils.APPS_DATASET.length + 1))) || await readProperty(dataset, poolUtils.REPLICA_PROPERTY) !== '-') {
		throw new Error('This cannot be replicated.');
	}

	if (dataset.startsWith(`${poolUtils.APPS_DATASET}/`) && !await DataService.hasApplication(dataset.slice(poolUtils.APPS_DATASET.length + 1))) {
		throw new Error('Apps not installed through this node cannot be replicated.');
	}

	const node = (await readNodes()).find((entry) => { return entry.id === nodeId && entry.role !== 'source'; });
	if (!node) {
		throw new Error('That node is no longer adopted.');
	}

	const name = dataset.slice(dataset.lastIndexOf('/') + 1);
	await module.updateJobProgress(job, `Turning ${(isEnabled ? 'on' : 'off')} replication of ${name} to ${node.name || node.address}...`);
	if (!await saveMembers(await changeMembers(dataset, nodeId, isEnabled))) {
		throw new Error('The change could not be saved. Try again.');
	}

	if (isEnabled && !(await readRecords()).some((record) => { return keyOf(record.dataset, record.nodeId) === keyOf(dataset, nodeId); })) {
		await restoreRecord(dataset, node);
	}

	transfers.delete(keyOf(dataset, nodeId));
	failingTransfers.delete(keyOf(dataset, nodeId));
	log.info(`Replication of ${dataset} to ${node.name || node.address} turned ${(isEnabled ? 'on' : 'off')}.`);
	await publish();
	return `Replication of ${name} to ${node.name || node.address} turned ${(isEnabled ? 'on' : 'off')}.`;
};

const readShareTitle = async (sharePath) => {
	for (const file of poolUtils.SHARE_FILES) {
		const content = await fs.readFile(path.join(poolUtils.SHARES_CONFIG_DIR, file), 'utf8').catch(() => { return ''; });
		const share = Object.values(ini.parse(content)).find((section) => { return section.path === sharePath; });
		if (share?.comment) {
			return share.comment;
		}
	}

	return null;
};

const titleOf = async (dataset) => {
	const name = dataset.slice(dataset.lastIndexOf('/') + 1);
	if (dataset.startsWith(`${poolUtils.APPS_DATASET}/`)) {
		return ((await DataService.getApplication(name))?.title || name);
	}

	const directory = (dataset.startsWith(`${poolUtils.BACKUP_DISKS_DATASET}/`) ? poolUtils.BACKUP_DISKS_DIR : poolUtils.FOLDERS_DIR);
	return (await readShareTitle(`${directory}/${name}`) || name);
};

const mismatchMessage = async (dataset, node) => {
	const title = await titleOf(dataset);
	const nodeName = (node.name || node.address);
	if (!node.isExternal) {
		return `${nodeName} already has different ${title} data, so ${title} cannot replicate to ${nodeName}. Nothing was deleted. Open ${title} on ${nodeName} and select Delete data to replicate it again.`;
	}

	if (dataset.startsWith(`${poolUtils.APPS_DATASET}/`)) {
		return `${nodeName} already has different ${title} data, so ${title} cannot replicate to ${nodeName}. Nothing was deleted. Remove the old ${title} data from ${nodeName}, then retry.`;
	}

	if (dataset.startsWith(`${poolUtils.BACKUP_DISKS_DATASET}/`)) {
		return `${nodeName} already has a backup disk named ${title} with different data, so ${title} cannot replicate to ${nodeName}. Nothing was deleted. Create a backup disk with a different name, turn on replication for the new backup disk and use the new backup disk for your backups.`;
	}

	return `${nodeName} already has a folder named ${title} with different data, so ${title} cannot replicate to ${nodeName}. Nothing was deleted. Create a folder with a different name, turn on replication for the new folder and move the files from ${title} into the new folder.`;
};

const receiveStatus = async (peer, payload) => {
	const { dataset, state } = payload || {};
	const key = keyOf(dataset, peer.id);
	if (!(await readTargets()).some((target) => { return keyOf(target.dataset, target.nodeId) === key; })) {
		return { status: 'failed', message: 'This node does not replicate that to you.' };
	}

	const now = Date.now();
	const previous = transfers.get(key);
	const lastAttemptAt = (previous?.lastAttemptAt ?? now);
	if (state === 'running') {
		const sent = (Number(payload.sent) || 0);
		const speed = (previous?.state === 'running' && previous.speed !== undefined && sent >= previous.sent && now > previous.updatedAt ? Math.round((sent - previous.sent) / (now - previous.updatedAt) * 1000) : null);
		transfers.set(key, { state, sent, total: (Number(payload.total) || 0), speed, lastAttemptAt, updatedAt: now });
	} else if (state === 'queued') {
		transfers.set(key, { state, lastAttemptAt, updatedAt: now });
	} else if (state === 'succeeded') {
		await saveRecord({ dataset, nodeId: peer.id, lastSucceededAt: now, lastSnapshot: payload.lastSnapshot, oldestSnapshotAt: (Number(payload.oldestSnapshotAt) || null) });
		transfers.set(key, { state, updatedAt: now });
		markWorking(failingTransfers, key, `${peer.name || peer.address} replicates ${dataset} again.`);
	} else if (state === 'interrupted') {
		transfers.set(key, { state, sent: (Number(payload.sent) || 0), total: (Number(payload.total) || 0), error: payload.error, lastAttemptAt, nextAttemptAt: now + RETRY_AFTER_INTERRUPTION_MS, updatedAt: now });
		markFailing(failingTransfers, key, 'interrupted', `Replication of ${dataset} to ${peer.name || peer.address} was interrupted: ${payload.error}`);
	} else {
		const error = (payload.isMismatched ? await mismatchMessage(dataset, (await readNodes()).find((node) => { return node.id === peer.id; }) ?? peer) : payload.error);
		transfers.set(key, { state: 'failed', error, lastAttemptAt, nextAttemptAt: now + RETRY_AFTER_FAILURE_MS, updatedAt: now });
		markFailing(failingTransfers, key, 'failed', `Replication of ${dataset} to ${peer.name || peer.address} failed: ${error}`);
	}

	await publish();
	if (state === 'succeeded') {
		const records = (await readRecords()).filter((record) => { return record.dataset === dataset; });
		const targets = (await readTargets()).filter((target) => { return target.dataset === dataset; });
		const destroyedSnapshots = await destroySnapshots(dataset, outdatedSwitchOverSnapshots(await readSnapshots(dataset), records, targets));
		if (destroyedSnapshots.size) {
			hostModule.eventEmitter.emit('host:storage:snapshots:fetch');
		}

		check(key);
	}

	return { status: 'ok' };
};

const report = async (peer, dataset, status) => {
	try {
		await hostModule.getPlugin('peer').call(peer.id, 'replication:status', { dataset, ...status });
	} catch (error) {
		log.warn(`Could not tell ${peer.name || peer.address} how replicating ${dataset} went:`, error);
	}
};

const makeReplica = async (dataset, nodeId) => {
	const { mode, rule } = ((await sanoidUtils.getPolicies([dataset]))[dataset] || {});
	await execa('zfs', ['set', `${poolUtils.REPLICA_PROPERTY}=${nodeId}`, dataset]);
	if (mode !== 'enabled') {
		return;
	}

	try {
		await (rule ? sanoidUtils.setReplica(dataset, rule) : sanoidUtils.setMode(dataset, 'paused'));
	} catch (error) {
		log.error(`Could not stop taking snapshots of ${dataset}, which is a replica now:`, error);
	}
};

const localDatasetOf = (peer, isExternal, dataset) => {
	return (isExternal ? `${poolUtils.REPLICAS_DATASET}/${externalPeersUtils.storeIdOf(peer)}/${dataset.slice(poolUtils.POOL_NAME.length + 1)}` : dataset);
};

const ownerIdOf = (peer, isExternal) => {
	return (isExternal ? externalPeersUtils.storeIdOf(peer) : peer.id);
};

const transfer = async (peer, isExternal, dataset, running) => {
	const local = localDatasetOf(peer, isExternal, dataset);
	const parent = local.slice(0, local.lastIndexOf('/'));
	let sent = 0;
	let total = 0;
	let reportedAt = 0;
	let reporting = Promise.resolve();
	let isReporting = false;
	let error = '';
	let isUnlisted = false;
	const list = async () => {
		if (isUnlisted && await readProperty(local, 'name') !== null) {
			isUnlisted = false;
			refreshLists();
		}
	};
	try {
		if (await readProperty(parent, 'name') === null) {
			await execa('zfs', ['create', '-p', '-o', 'canmount=off', parent]);
		}

		if (!isExternal && (await virtualIpUtils.holdsVirtualIp() || isPromoting)) {
			log.warn(`Did not replicate ${dataset} from ${peer.name || peer.address}: this node took over the virtual IP.`);
			return;
		}

		isUnlisted = (!isExternal && await readProperty(local, 'name') === null);
		if (running.isStopped) {
			return;
		}

		const subprocess = execa('syncoid', [
			'--no-sync-snap',
			'--no-privilege-elevation',
			`--sshconfig=${SSH_CONFIG_PATH}`,
			'--pv-options=-n -b',
			'--sendoptions=p',
			`--recvoptions=${[...(isExternal ? ['u', 'o canmount=noauto'] : []), `o ${poolUtils.REPLICA_PROPERTY}=${ownerIdOf(peer, isExternal)}`].join(' ')}`,
			`${peer.id}:${dataset}`,
			local
		], { reject: false, detached: true });
		running.subprocess = subprocess;
		subprocess.stdout.on('data', (chunk) => {
			const match = chunk.toString().match(SIZE_PATTERN);
			if (match) {
				total = Math.round(Number(match[1]) * SIZE_UNITS[match[2]]);
				sent = 0;
			}
		});
		subprocess.stderr.on('data', (chunk) => {
			for (const line of chunk.toString().split('\n')) {
				if (/^\d+$/.test(line.trim())) {
					sent = Number(line.trim());
				} else if (line.trim()) {
					error = line.trim();
				}
			}

			if (!isReporting && Date.now() - reportedAt > PROGRESS_REPORT_MS) {
				reportedAt = Date.now();
				isReporting = true;
				list().catch((error) => { log.warn(`Could not check whether ${local} is already here:`, error); });
				reporting = report(peer, dataset, { state: 'running', sent, total: Math.max(total, sent) }).finally(() => { isReporting = false; });
			}
		});
		const { exitCode, stdout, stderr } = await subprocess;
		await reporting;
		if (exitCode === 0) {
			const receivedSnapshots = await readSnapshots(local);
			const newestOnSource = stdout.match(UP_TO_DATE_PATTERN)?.[1];
			const newestOnSourceIndex = receivedSnapshots.findIndex((snapshot) => { return snapshot.name === newestOnSource; });
			if (newestOnSourceIndex !== -1 && newestOnSourceIndex < receivedSnapshots.length - 1) {
				await execa('zfs', ['rollback', '-r', `${local}@${newestOnSource}`]);
				receivedSnapshots.splice(newestOnSourceIndex + 1);
				log.info(`Rolled ${local} back to ${newestOnSource}, the newest snapshot on ${peer.name || peer.address}.`);
			}

			const appUpdateSnapshots = receivedSnapshots.filter((snapshot) => { return snapshot.name.startsWith(poolUtils.APP_UPDATE_SNAPSHOT_PREFIX); });
			const records = (await readRecords()).filter((record) => { return record.dataset === local && record.nodeId !== peer.id; });
			const destroyedSnapshots = await destroySnapshots(local, [...appUpdateSnapshots.slice(0, -1), ...outdatedSwitchOverSnapshots(receivedSnapshots, records, [])]);
			hostModule.eventEmitter.emit('replication:received');
			const snapshots = receivedSnapshots.filter((snapshot) => { return !destroyedSnapshots.has(snapshot.name); });
			markWorking(failingPulls, keyOf(dataset, peer.id), `Replicating ${dataset} from ${peer.name || peer.address} works again.`);
			await report(peer, dataset, { state: 'succeeded', lastSnapshot: (snapshots.at(-1)?.name || ''), oldestSnapshotAt: (snapshots[0]?.createdAt || null) });
			return;
		}

		const token = await readProperty(local, 'receive_resume_token');
		if (token && token !== '-') {
			await report(peer, dataset, { state: 'interrupted', sent, total: Math.max(total, sent), error: `The connection to ${peer.name || peer.address} dropped.` });
			return;
		}

		if (MISMATCH_PATTERN.test(stdout) || MISMATCH_PATTERN.test(stderr)) {
			markFailing(failingPulls, keyOf(dataset, peer.id), 'mismatched', `Did not replicate ${dataset} from ${peer.name || peer.address}: ${local} holds different data and was left untouched.`);
			await report(peer, dataset, { state: 'failed', isMismatched: true });
			return;
		}

		markFailing(failingPulls, keyOf(dataset, peer.id), 'failed', `Replicating ${dataset} from ${peer.name || peer.address} failed: ${error}`);
		await report(peer, dataset, { state: 'failed', error: 'The replication did not finish.' });
	} catch (caught) {
		markFailing(failingPulls, keyOf(dataset, peer.id), 'failed', `Replicating ${dataset} from ${peer.name || peer.address} failed:`, caught);
		await reporting;
		await report(peer, dataset, { state: 'failed', error: 'The replication did not finish.' });
	}
};

const waitForSlot = (running, isUrgent) => {
	const { lane } = running;
	if (lane.active < lane.limit) {
		lane.active += 1;
		return Promise.resolve(true);
	}

	return new Promise((resolve) => {
		running.start = resolve;
		if (isUrgent) {
			lane.waiting.unshift(running);
		} else {
			lane.waiting.push(running);
		}
	});
};

const releaseSlot = (lane) => {
	const next = lane.waiting.shift();
	if (next) {
		next.start(true);
	} else {
		lane.active -= 1;
	}
};

const reportQueued = () => {
	[...smallTransfers.waiting, ...bigTransfers.waiting].forEach((running) => {
		report(running.peer, running.dataset, { state: 'queued' });
	});
};

const pull = async (peer, isExternal, payload) => {
	const dataset = payload?.dataset;
	if (!isReplicableDataset(dataset)) {
		return { status: 'failed', message: 'That cannot be replicated.' };
	}

	if (!isExternal && await virtualIpUtils.holdsVirtualIp()) {
		return { status: 'failed', message: 'This node holds the virtual IP and takes no replication from the cluster.' };
	}

	const local = localDatasetOf(peer, isExternal, dataset);
	const owner = await readProperty(local, poolUtils.REPLICA_PROPERTY);
	if (owner !== null && owner !== ownerIdOf(peer, isExternal)) {
		if (isExternal) {
			return { status: 'failed', message: 'This node already has its own data with the same name.' };
		}

		log.warn(`${local} becomes a replica of ${peer.name || peer.address}, which holds the virtual IP; changes made here since the last common snapshot are dropped.`);
		await makeReplica(local, peer.id);
		refreshLists();
	}

	const existing = pulling.get(local);
	if (existing?.peer.id === peer.id) {
		if (payload.isUrgent && existing.lane.waiting.includes(existing)) {
			existing.lane.waiting.splice(existing.lane.waiting.indexOf(existing), 1);
			existing.lane.waiting.unshift(existing);
		}

		return { status: 'ok', isQueued: existing.lane.waiting.includes(existing) };
	}

	const lane = (Number.isFinite(payload.size) && payload.size < SMALL_TRANSFER_BYTES ? smallTransfers : bigTransfers);
	const running = { peer, dataset, isExternal, lane, subprocess: null, promise: null, start: null, isStopped: false };
	pulling.set(local, running);
	const stopped = (existing ? stopTransfers([existing]) : Promise.resolve());
	running.promise = waitForSlot(running, Boolean(payload.isUrgent)).then(async (isStarted) => {
		if (!isStarted) {
			return;
		}

		try {
			await stopped;
			await transfer(peer, isExternal, dataset, running);
		} finally {
			releaseSlot(lane);
		}
	}).finally(() => {
		if (pulling.get(local) === running) {
			pulling.delete(local);
		}
	});
	return { status: 'ok', isQueued: lane.waiting.includes(running) };
};

const held = async (peer, isExternal, payload) => {
	const dataset = payload?.dataset;
	if (!isReplicableDataset(dataset)) {
		return { status: 'failed', message: 'That cannot be replicated.' };
	}

	const local = localDatasetOf(peer, isExternal, dataset);
	if (await readProperty(local, poolUtils.REPLICA_PROPERTY) !== ownerIdOf(peer, isExternal)) {
		return { status: 'ok', lastSnapshot: null, oldestSnapshotAt: null };
	}

	const snapshots = await readSnapshots(local);
	return { status: 'ok', lastSnapshot: (snapshots.at(-1)?.name || null), oldestSnapshotAt: (snapshots[0]?.createdAt || null) };
};

const stopTransfers = async (running) => {
	for (const entry of running) {
		entry.isStopped = true;
	}

	for (const entry of running.filter((item) => { return item.lane.waiting.includes(item); })) {
		entry.lane.waiting.splice(entry.lane.waiting.indexOf(entry), 1);
		entry.start(false);
	}

	for (const entry of running.filter((item) => { return item.subprocess?.pid; })) {
		try {
			process.kill(-entry.subprocess.pid, 'SIGTERM');
		} catch (error) {
			log.warn('Could not stop a replication that was still running:', error);
		}
	}

	await Promise.allSettled(running.map((entry) => { return entry.promise; }));
};

const promoteReplicas = async () => {
	isPromoting = true;
	await stopTransfers([...pulling.values()].filter((entry) => { return !entry.isExternal; }));
	const replicas = await datasetsUtils.listReplicas();
	if (!replicas.length) {
		return;
	}

	log.info(`This node took over the virtual IP; ${replicas.length} replicated datasets become its own.`);
	const policies = ((await DataService.getConfiguration()).receivedSnapshotPolicies || []);
	for (const dataset of replicas) {
		try {
			const token = await readProperty(dataset, 'receive_resume_token');
			if (token && token !== '-') {
				await execa('zfs', ['receive', '-A', dataset]);
			}

			await execa('zfs', ['inherit', poolUtils.REPLICA_PROPERTY, dataset]);
			const policy = policies.find((entry) => { return entry?.dataset === dataset; });
			await sanoidUtils.setMode(dataset, (sanoidUtils.MODES.includes(policy?.mode) ? policy.mode : 'enabled'));
			if (policy?.mode !== 'disabled' && policy?.rule) {
				await sanoidUtils.setRule(dataset, policy.rule);
			}
		} catch (error) {
			log.error(`Could not make ${dataset} this node's own:`, error);
		}
	}

	refreshLists();
};

const markReplicas = async () => {
	const { virtualIp, virtualIpHolder, peers } = await DataService.getConfiguration();
	if (!virtualIp?.address || !virtualIpHolder || await virtualIpUtils.holdsVirtualIp()) {
		return;
	}

	const holder = (peers || []).find((peer) => { return peer.id === virtualIpHolder; });
	const name = (holder?.name || holder?.address || virtualIpHolder);
	const replicas = await datasetsUtils.listReplicas();
	const datasets = (await readRecords()).filter((record) => { return record.nodeId === virtualIpHolder && record.lastSucceededAt && !replicas.includes(record.dataset); }).map((record) => { return record.dataset; });
	let hasMarked = false;
	for (const dataset of datasets) {
		try {
			if (await readProperty(dataset, 'name') === null) {
				continue;
			}

			await makeReplica(dataset, virtualIpHolder);
			hasMarked = true;
			log.info(`${dataset} is now a replica of ${name}, which holds the virtual IP.`);
		} catch (error) {
			log.error(`Could not make ${dataset} a replica of ${name}:`, error);
		}
	}

	if (hasMarked) {
		refreshLists();
	}
};

const queueMarking = () => {
	following = following.then(markReplicas).catch((error) => { log.error('Could not mark what this node replicates from the node holding the virtual IP:', error); });
};

const followVirtualIp = async () => {
	const holds = await virtualIpUtils.holdsVirtualIp();
	if (holds && isHolder === false) {
		try {
			await promoteReplicas();
		} finally {
			isPromoting = false;
		}
	}

	const hasChanged = (isHolder !== null && isHolder !== holds);
	isHolder = holds;
	if (hasChanged) {
		check();
	}
};

const waitForPromotion = () => {
	return following;
};

const buildPayload = async () => {
	return { members: await readMembers() };
};

const receive = async (peer, payload) => {
	const members = (Array.isArray(payload?.members) ? payload.members : []).filter((member) => {
		return isReplicableDataset(member?.dataset) && nodeIdUtils.isNodeId(member.nodeId) && Number.isFinite(member.enabledAt);
	}).map(({ dataset, nodeId, enabledAt }) => { return { dataset, nodeId, enabledAt }; });
	if (!await saveMembers(members)) {
		log.warn(`Could not keep the replication settings from ${peer.name || peer.address}.`);
		return { status: 'failed', message: 'The replication settings could not be kept.' };
	}

	if (await virtualIpUtils.holdsVirtualIp()) {
		check();
	}

	return { status: 'ok' };
};

const sleep = (ms) => {
	return new Promise((resolve) => { setTimeout(resolve, ms); });
};

const replicateNow = async (dataset, nodeId, timeoutMs) => {
	const key = keyOf(dataset, nodeId);
	const target = (await readTargets()).find((entry) => { return keyOf(entry.dataset, entry.nodeId) === key; });
	const node = (await readNodes()).find((entry) => { return entry.id === nodeId; });
	const newest = (await readSnapshots(dataset)).at(-1);
	if (!target || !node || !newest) {
		throw new Error(`${dataset} is not replicated to ${node?.name || node?.address || nodeId}.`);
	}

	urgentKeys.add(key);
	try {
		const state = transfers.get(key)?.state;
		if (state === 'queued') {
			const record = (await readRecords()).find((entry) => { return keyOf(entry.dataset, entry.nodeId) === key; });
			await request(target, node, await estimateSize(dataset, record?.lastSnapshot, newest.name));
		} else if (state !== 'running') {
			transfers.delete(key);
		}

		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			const record = (await readRecords()).find((entry) => { return keyOf(entry.dataset, entry.nodeId) === key; });
			const received = (await readSnapshots(dataset)).find((snapshot) => { return snapshot.name === record?.lastSnapshot; });
			if (received && received.transactionGroup >= newest.transactionGroup) {
				return;
			}

			const transfer = transfers.get(key);
			if (transfer?.state === 'failed') {
				throw new Error(transfer.error || `${dataset} could not be replicated.`);
			}

			if (!['running', 'queued'].includes(transfer?.state) || Date.now() - transfer.updatedAt > SWITCH_OVER_SILENCE_MS) {
				transfers.delete(key);
				await request(target, node, await estimateSize(dataset, record?.lastSnapshot, newest.name));
			}

			await sleep(SWITCH_OVER_POLL_MS);
		}

		throw new Error(`${dataset} did not finish replicating in time.`);
	} finally {
		urgentKeys.delete(key);
	}
};

const retryReplication = async (job, module) => {
	const { dataset, nodeId } = job.data.config;
	const node = (await readNodes()).find((entry) => { return entry.id === nodeId; });
	if (!node) {
		throw new Error('That node is no longer adopted.');
	}

	const name = dataset.slice(dataset.lastIndexOf('/') + 1);
	const key = keyOf(dataset, nodeId);
	const transfer = transfers.get(key);
	if (transfer?.state !== 'failed') {
		return `Replication of ${name} to ${node.name || node.address} is no longer failing.`;
	}

	await module.updateJobProgress(job, `Retrying replication of ${name} to ${node.name || node.address}...`);
	transfers.set(key, { ...transfer, nextAttemptAt: null });
	check(key);
	return `Replication of ${name} to ${node.name || node.address} is queued to start again.`;
};

const deleteReplica = async (job, module) => {
	const { dataset } = job.data.config;
	if (!isReplicableDataset(dataset)) {
		throw new Error('Only the data of an app, a folder or a backup disk can be deleted.');
	}

	const sourceId = await readProperty(dataset, poolUtils.REPLICA_PROPERTY);
	const received = ((await DataService.getConfiguration()).receivedReplications || []).find((entry) => { return entry.dataset === dataset && entry.sourceId === sourceId; });
	const title = await titleOf(dataset);
	if (!received || !isMismatched(received)) {
		throw new Error(`The ${title} data on this node is not blocking replication, so nothing was deleted.`);
	}

	await module.updateJobProgress(job, `Deleting the ${title} data on this node...`);
	const running = pulling.get(dataset);
	if (running) {
		await stopTransfers([running]);
	}

	if (isPromoting || await virtualIpUtils.holdsVirtualIp() || await readProperty(dataset, poolUtils.REPLICA_PROPERTY) !== sourceId) {
		throw new Error(`This node now uses the ${title} data itself, so nothing was deleted.`);
	}

	const { exitCode, stderr } = await execa('zfs', ['destroy', '-r', dataset], { reject: false });
	if (exitCode !== 0) {
		log.error(`Could not delete the replica ${dataset}: ${stderr}`);
		throw new Error(`The ${title} data could not be deleted. Try again.`);
	}

	failingPulls.delete(keyOf(dataset, sourceId));
	log.info(`Deleted the replica ${dataset}, which held different data than its source.`);
	refreshLists();
	module.eventEmitter.emit('host:storage:snapshots:fetch');
	await publishReceived();
	return `The ${title} data on this node was deleted. ${title} replicates here again on the next try.`;
};

const register = (module) => {
	hostModule = module;
	virtualIpUtils.alreadyHeldVirtualIp().then((holds) => { isHolder = holds; });
	forgetRemovedNodes().then(check);
	queueMarking();
	module.addJobSchedule(
		'host:replications:check',
		{ pattern: `0 */${CHECK_SCHEDULE_MINUTES} * * * *` },
		{ snapshots: true }
	);
	module.eventEmitter
		.on('host:peers:updated', () => {
			forgetRemovedNodes();
		})
		.on('host:peers:external:updated', () => {
			forgetRemovedNodes();
		})
		.on('host:storage:prepared', () => {
			forgetRemovedNodes();
		})
		.on('host:network:virtualIp:updated', () => {
			following = following.then(followVirtualIp).catch((error) => { log.error('Could not follow the virtual IP:', error); });
		})
		.on('host:network:virtualIp:holder:updated', () => {
			queueMarking();
		});
};

export default {
	name: 'replication',
	register,
	buildPayload,
	receive,
	readTargets,
	waitForPromotion,
	pull,
	held,
	receiveStatus,
	receiveSummary,
	replicateNow,
	titleOf,
	pollers: [
		{ run: publishReceived, interval: CHECK_INTERVAL_MS, audience: 'admin' },
		{ run: reportQueued, interval: QUEUED_REPORT_MS, keepAlive: true }
	],
	commands: {
		'host:replications:toggle': { job: 'host:replications:toggle' },
		'host:replications:retry': { job: 'host:replications:retry', parallel: true },
		'host:replications:delete': { job: 'host:replications:delete' }
	},
	jobs: {
		'host:replications:toggle': toggleReplication,
		'host:replications:retry': retryReplication,
		'host:replications:delete': deleteReplica,
		'host:replications:check': async () => {
			await check();
			return ``;
		}
	}
};

import { execa } from 'execa';
import DataService from '../../database/data_service.js';
import * as discovery from './discovery.js';
import * as sanoid from '../../utils/sanoid.js';
import { holdsVirtualIp } from '../../utils/virtual_ip.js';
import { APPS_DATASET, FOLDERS_DATASET, BACKUP_DISKS_DATASET, SCOPE_PROPERTY, NODE_SCOPE } from '../../utils/pool.js';
import { createLog } from '../../utils/log.js';

const log = createLog('host:snapshot_rules');

const REPLICATED_PARENTS = [APPS_DATASET, FOLDERS_DATASET, BACKUP_DISKS_DATASET];
const REPLICA_PROPERTY = 'univrs:replica-of';

let hostModule = null;
let syncing = false;
let syncAgain = false;
const sent = new Map();

const loadRules = async (module) => {
	try {
		module.setState('snapshotRules', await sanoid.getRules());
	} catch (error) {
		log.error('loadRules:', error);
		module.setState('snapshotRules', false);
	}
	module.emitChanged('host:snapshotRules', module.getState('snapshotRules'), { audience: 'admin' });
};

const announceChange = (module) => {
	module.eventEmitter.emit('configured:updated');
	module.eventEmitter.emit('shares:updated');
};

const createRule = async (job, module) => {
	const { rule } = job.data.config;
	await module.updateJobProgress(job, `Creating snapshot rule ${rule?.name}...`);
	await sanoid.saveRule(null, rule);
	announceChange(module);
	return `Snapshot rule ${rule.name} created.`;
};

const updateRule = async (job, module) => {
	const { name, rule } = job.data.config;
	await module.updateJobProgress(job, `Updating snapshot rule ${name}...`);
	await sanoid.saveRule(name, rule);
	announceChange(module);
	return `Snapshot rule ${rule.name} updated.`;
};

const deleteRule = async (job, module) => {
	const { name } = job.data.config;
	await module.updateJobProgress(job, `Deleting snapshot rule ${name}...`);
	await sanoid.deleteRule(name);
	announceChange(module);
	return `Snapshot rule ${name} deleted.`;
};

const listReplicatedDatasets = async () => {
	const { exitCode, stdout } = await execa('zfs', ['list', '-H', '-d', '1', '-o', `name,${SCOPE_PROPERTY}`, ...REPLICATED_PARENTS], { reject: false });
	if (exitCode !== 0) {
		return [];
	}

	return stdout.split('\n').map((line) => { return line.split('\t'); }).filter(([name, scope]) => {
		return REPLICATED_PARENTS.some((parent) => { return name.startsWith(`${parent}/`) && !name.slice(parent.length + 1).includes('/'); }) && String(scope).toLowerCase() !== NODE_SCOPE;
	}).map(([name]) => { return name; });
};

const readPolicies = async () => {
	const datasets = await listReplicatedDatasets();
	const policies = await sanoid.getPolicies(datasets);
	return datasets.filter((dataset) => { return policies[dataset]; }).map((dataset) => {
		return { dataset, mode: policies[dataset].mode, rule: policies[dataset].rule };
	});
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
			const { peers } = await DataService.getConfiguration();
			if (!(peers || []).length || !await holdsVirtualIp()) {
				sent.clear();
				continue;
			}

			const visible = new Set(discovery.discover().map((node) => { return node.id; }));
			sent.forEach((digest, peerId) => {
				if (!visible.has(peerId)) {
					sent.delete(peerId);
				}
			});
			const payload = { rules: await sanoid.exportRules(), policies: await readPolicies() };
			const digest = JSON.stringify(payload);
			for (const peer of peers.filter((entry) => { return visible.has(entry.id) && sent.get(entry.id) !== digest; })) {
				sent.set(peer.id, digest);
				try {
					await hostModule.getPlugin('peer').call(peer.id, 'snapshotRules:sync', payload);
					log.info(`Sent the snapshot rules to ${peer.name || peer.address}.`);
				} catch (error) {
					sent.delete(peer.id);
					log.warn(`Could not send the snapshot rules to ${peer.name || peer.address}:`, error);
				}
			}
		} while (syncAgain);
	} catch (error) {
		log.warn('Could not send the snapshot rules:', error);
	} finally {
		syncing = false;
	}
};

const listReplicas = async () => {
	const { exitCode, stdout: zfsList } = await execa('zfs', ['list', '-j', '-d', '1', '-o', `name,${REPLICA_PROPERTY}`, ...REPLICATED_PARENTS], { reject: false });
	if (exitCode !== 0) {
		return [];
	}

	return Object.values(JSON.parse(zfsList || '{}')?.datasets || {}).filter((dataset) => {
		const source = dataset.properties?.[REPLICA_PROPERTY]?.value;
		return (Boolean(source) && source !== '-');
	}).map((dataset) => { return dataset.name; });
};

const applyPolicies = async (policies) => {
	const replicated = await listReplicatedDatasets();
	const replicas = await listReplicas();
	for (const policy of policies) {
		if (!replicated.includes(policy?.dataset) || !sanoid.MODES.includes(policy.mode)) {
			continue;
		}

		try {
			if (replicas.includes(policy.dataset)) {
				await ((policy.mode === 'enabled' && policy.rule) ? sanoid.setReplica(policy.dataset, policy.rule) : sanoid.setMode(policy.dataset, 'paused'));
				continue;
			}

			await sanoid.setMode(policy.dataset, policy.mode);
			if (policy.mode !== 'disabled' && policy.rule) {
				await sanoid.setRule(policy.dataset, policy.rule);
			}
		} catch (error) {
			log.warn(`Could not apply the snapshot rule of ${policy.dataset}:`, error);
		}
	}
};

const receive = async (peer, payload) => {
	if (await holdsVirtualIp()) {
		return { status: 'failed', message: 'This node holds the virtual IP and keeps its own snapshot rules.' };
	}

	const sender = discovery.discover().find((node) => { return node.id === peer.id; });
	if (!sender?.holdsVirtualIp) {
		return { status: 'failed', message: 'Snapshot rules are only taken from the node holding the virtual IP.' };
	}

	try {
		await sanoid.importRules(payload?.rules);
		const policies = (Array.isArray(payload?.policies) ? payload.policies : []);
		await DataService.setConfiguration('receivedSnapshotPolicies', policies);
		await applyPolicies(policies);
	} catch (error) {
		log.warn(`Could not take the snapshot rules from ${peer.name || peer.address}:`, error);
		return { status: 'failed', message: 'The snapshot rules could not be applied.' };
	}

	await loadRules(hostModule);
	return { status: 'ok' };
};

const register = (module) => {
	hostModule = module;
	sanoid.ensureScheduleScripts()
		.catch((error) => { log.error('Could not add the snapshot check to every rule:', error); })
		.finally(() => {
			loadRules(module);
			sync();
		});
	module.eventEmitter
		.on('configured:updated', () => {
			loadRules(module);
			sync();
		})
		.on('shares:updated', () => {
			loadRules(module);
			sync();
		})
		.on('host:peers:updated', () => {
			sync();
		})
		.on('host:network:virtualIp:updated', () => {
			sync();
		})
		.on('host:discovery:updated', () => {
			sync();
		})
		.on('replication:received', async () => {
			if (await holdsVirtualIp()) {
				return;
			}

			await applyPolicies((await DataService.getConfiguration()).receivedSnapshotPolicies || []);
			await loadRules(module);
		});
};

export default {
	name: 'snapshot_rules',
	register,
	receive,
	commands: {
		'host:snapshotRules:create': { job: 'host:snapshotRules:create' },
		'host:snapshotRules:update': { job: 'host:snapshotRules:update' },
		'host:snapshotRules:delete': { job: 'host:snapshotRules:delete' }
	},
	jobs: {
		'host:snapshotRules:create': createRule,
		'host:snapshotRules:update': updateRule,
		'host:snapshotRules:delete': deleteRule
	}
};

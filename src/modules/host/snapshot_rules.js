import { execa } from 'execa';
import DataService from '../../database/data_service.js';
import * as sanoidUtils from '../../utils/sanoid.js';
import * as virtualIpUtils from '../../utils/virtual_ip.js';
import * as datasetsUtils from '../../utils/datasets.js';
import * as poolUtils from '../../utils/pool.js';
import { createLog } from '../../utils/log.js';

const log = createLog('host:snapshot_rules');


let hostModule = null;

const loadRules = async (module) => {
	try {
		module.setState('snapshotRules', await sanoidUtils.getRules());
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
	await sanoidUtils.saveRule(null, rule);
	announceChange(module);
	return `Snapshot rule ${rule.name} created.`;
};

const updateRule = async (job, module) => {
	const { name, rule } = job.data.config;
	await module.updateJobProgress(job, `Updating snapshot rule ${name}...`);
	await sanoidUtils.saveRule(name, rule);
	announceChange(module);
	return `Snapshot rule ${rule.name} updated.`;
};

const deleteRule = async (job, module) => {
	const { name } = job.data.config;
	await module.updateJobProgress(job, `Deleting snapshot rule ${name}...`);
	await sanoidUtils.deleteRule(name);
	announceChange(module);
	return `Snapshot rule ${name} deleted.`;
};

const listReplicatedDatasets = async () => {
	const { exitCode, stdout } = await execa('zfs', ['list', '-H', '-d', '1', '-o', `name,${poolUtils.SCOPE_PROPERTY}`, ...poolUtils.REPLICATED_PARENTS], { reject: false });
	if (exitCode !== 0) {
		return [];
	}

	return stdout.split('\n').map((line) => { return line.split('\t'); }).filter(([name, scope]) => {
		return poolUtils.REPLICATED_PARENTS.some((parent) => { return name.startsWith(`${parent}/`) && !name.slice(parent.length + 1).includes('/'); }) && String(scope).toLowerCase() !== poolUtils.NODE_SCOPE;
	}).map(([name]) => { return name; });
};

const readPolicies = async () => {
	const datasets = await listReplicatedDatasets();
	const policies = await sanoidUtils.getPolicies(datasets);
	return datasets.filter((dataset) => { return policies[dataset]; }).map((dataset) => {
		return { dataset, mode: policies[dataset].mode, rule: policies[dataset].rule };
	});
};

const buildPayload = async () => {
	return { rules: await sanoidUtils.exportRules(), policies: await readPolicies() };
};

const applyPolicies = async (policies) => {
	const replicated = await listReplicatedDatasets();
	const replicas = await datasetsUtils.listReplicas();
	for (const policy of policies) {
		if (!replicated.includes(policy?.dataset) || !sanoidUtils.MODES.includes(policy.mode)) {
			continue;
		}

		try {
			if (replicas.includes(policy.dataset)) {
				await ((policy.mode === 'enabled' && policy.rule) ? sanoidUtils.setReplica(policy.dataset, policy.rule) : sanoidUtils.setMode(policy.dataset, 'paused'));
				continue;
			}

			await sanoidUtils.setMode(policy.dataset, policy.mode);
			if (policy.mode !== 'disabled' && policy.rule) {
				await sanoidUtils.setRule(policy.dataset, policy.rule);
			}
		} catch (error) {
			log.warn(`Could not apply the snapshot rule of ${policy.dataset}:`, error);
		}
	}
};

const receive = async (peer, payload) => {
	try {
		await sanoidUtils.importRules(payload?.rules);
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
	sanoidUtils.ensureScheduleScripts()
		.catch((error) => { log.error('Could not add the snapshot check to every rule:', error); })
		.finally(() => {
			loadRules(module);
		});
	module.eventEmitter
		.on('configured:updated', () => {
			loadRules(module);
		})
		.on('shares:updated', () => {
			loadRules(module);
		})
		.on('replication:received', async () => {
			if (await virtualIpUtils.holdsVirtualIp()) {
				return;
			}

			await applyPolicies((await DataService.getConfiguration()).receivedSnapshotPolicies || []);
			await loadRules(module);
		});
};

export default {
	name: 'snapshot_rules',
	register,
	buildPayload,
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

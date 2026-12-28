import { execa } from 'execa';
import DataService from '../../database/data_service.js';
import * as virtualIpUtils from '../../utils/virtual_ip.js';
import * as replicationEmail from '../../emails/replication.js';
import { createLog } from '../../utils/log.js';

const log = createLog('host:replication_alerts');

const CHECK_INTERVAL_MS = 5 * 60000;
const ALERT_AFTER_MS = 3600000;
const REMINDER_INTERVAL_MS = 24 * 3600000;
const SEND_TIMEOUT_MS = 60000;
const BEHIND_ERROR = 'No new snapshot has been replicated for more than a day.';

let isSendFailing = false;

const isSameItem = (first, second) => {
	return first.dataset === second.dataset && first.nodeId === second.nodeId;
};

const errorOf = (replication) => {
	if (['failed', 'interrupted'].includes(replication.state)) {
		return replication.error || 'The replication did not finish.';
	}

	return (replication.isBehind && replication.state === 'queued' ? BEHIND_ERROR : null);
};

const isSettled = (problem, replication, now) => {
	if (!replication || replication.state === 'paused' || replication.lastSucceededAt > problem.since) {
		return true;
	}

	return replication.state === 'running' && now - replication.lastAttemptAt > ALERT_AFTER_MS;
};

const updateProblems = (previous, replications, now) => {
	const kept = previous.filter((problem) => {
		return !isSettled(problem, replications.find((replication) => { return isSameItem(replication, problem); }), now);
	});
	return replications.flatMap((replication) => {
		const problem = kept.find((entry) => { return isSameItem(entry, replication); });
		const error = errorOf(replication);
		if (error === null) {
			return (problem ? [{ ...problem, isFailing: false }] : []);
		}

		return [{
			dataset: replication.dataset,
			nodeId: replication.nodeId,
			since: (problem?.since ?? now),
			emailedAt: (problem?.emailedAt ?? null),
			error,
			isFailing: true
		}];
	});
};

const selectProblems = (problems, now) => {
	const due = problems.filter((problem) => { return problem.isFailing && now - problem.since > ALERT_AFTER_MS; });
	const emailed = due.filter((problem) => { return problem.emailedAt; });
	if (emailed.some((problem) => { return now - problem.emailedAt >= REMINDER_INTERVAL_MS; })) {
		return due;
	}

	return due.filter((problem) => {
		return !problem.emailedAt && !problems.some((entry) => { return entry.emailedAt && entry.nodeId === problem.nodeId && entry.error === problem.error; });
	});
};

const composeEmail = async (module, smtp, problems, nodes) => {
	const items = [];
	for (const problem of problems) {
		const node = nodes.find((entry) => { return entry.id === problem.nodeId; });
		items.push({
			title: await module.getPlugin('replication').titleOf(problem.dataset),
			nodeName: (node?.name || node?.address || 'a removed node'),
			since: problem.since,
			error: problem.error
		});
	}
	return await replicationEmail.compose({ to: smtp.recipients, hostname: (module.getState('system')?.osInfo?.fqdn || 'this node'), problems: items });
};

const sendEmail = async (module, smtp, problems, nodes) => {
	const input = await composeEmail(module, smtp, problems, nodes);
	const { exitCode, stderr } = await execa('msmtp', ['--', ...smtp.recipients], { input, reject: false, timeout: SEND_TIMEOUT_MS });
	if (exitCode === 0) {
		log.info(`Emailed ${problems.length} replication problems.`);
		isSendFailing = false;
		return true;
	}

	if (!isSendFailing) {
		isSendFailing = true;
		log.warn(`Could not email the replication problems: ${stderr}`);
	}

	return false;
};

const checkProblems = async (module) => {
	const { smtp, peers, externalPeers, replicationProblems } = await DataService.getConfiguration();
	const previous = (replicationProblems || []);
	if (!await virtualIpUtils.holdsVirtualIp()) {
		if (previous.length) {
			await DataService.setConfiguration('replicationProblems', []);
		}

		return;
	}

	const state = module.getState('replications');
	if (!state) {
		return;
	}

	const now = Date.now();
	const replications = Object.entries(state).flatMap(([dataset, entries]) => {
		return entries.filter((entry) => { return entry.isEnabled; }).map((entry) => { return { ...entry, dataset }; });
	});
	let problems = updateProblems(previous, replications, now);
	const selected = (smtp?.recipients?.length ? selectProblems(problems, now) : []);
	if (selected.length && await sendEmail(module, smtp, selected, [...(peers || []), ...(externalPeers || [])])) {
		const isReminder = selected.some((problem) => { return problem.emailedAt; });
		problems = problems.map((problem) => { return (selected.includes(problem) || (isReminder && problem.emailedAt) ? { ...problem, emailedAt: now } : problem); });
	}

	if (JSON.stringify(problems) !== JSON.stringify(previous)) {
		await DataService.setConfiguration('replicationProblems', problems);
	}
};

export default {
	name: 'replication_alerts',
	pollers: [
		{ run: checkProblems, interval: CHECK_INTERVAL_MS, keepAlive: true }
	]
};

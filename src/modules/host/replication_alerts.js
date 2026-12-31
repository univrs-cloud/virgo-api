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

const isDropped = (problem, replication, now) => {
	if (replication.state === 'paused') {
		return true;
	}

	return !problem.emailedAt && replication.state === 'running' && now - replication.lastAttemptAt > ALERT_AFTER_MS;
};

const updateProblems = (previous, replications, now) => {
	return replications.flatMap((replication) => {
		const known = previous.find((entry) => { return isSameItem(entry, replication); });
		const isFixed = Boolean(known && replication.lastSucceededAt > known.since);
		const problem = (known && !isFixed && isDropped(known, replication, now) ? null : known);
		const error = errorOf(replication);
		if (error === null) {
			if (!problem || (isFixed && !problem.emailedAt)) {
				return [];
			}

			return [{ ...problem, isFailing: false, ...(isFixed && { fixedAt: (problem.fixedAt ?? replication.lastSucceededAt) }) }];
		}

		return [{
			dataset: replication.dataset,
			nodeId: replication.nodeId,
			since: (problem && !isFixed ? problem.since : now),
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
		return !problem.emailedAt && !problems.some((entry) => { return entry.emailedAt && entry.isFailing && entry.nodeId === problem.nodeId && entry.error === problem.error; });
	});
};

const selectFixed = (problems) => {
	return (problems.some((problem) => { return problem.emailedAt && !problem.fixedAt; }) ? [] : problems.filter((problem) => { return problem.fixedAt; }));
};

const composeEmail = async (module, smtp, problems, nodes, compose) => {
	const items = [];
	for (const problem of problems) {
		const node = nodes.find((entry) => { return entry.id === problem.nodeId; });
		items.push({
			title: await module.getPlugin('replication').titleOf(problem.dataset),
			nodeName: (node?.name || node?.address || 'a removed node'),
			since: problem.since,
			fixedAt: problem.fixedAt,
			error: problem.error
		});
	}
	return await compose({ to: smtp.recipients, hostname: (module.getState('system')?.osInfo?.fqdn || 'this node'), problems: items });
};

const sendEmail = async (module, smtp, problems, nodes, compose) => {
	const input = await composeEmail(module, smtp, problems, nodes, compose);
	const { exitCode, stderr } = await execa('msmtp', ['--', ...smtp.recipients], { input, reject: false, timeout: SEND_TIMEOUT_MS });
	if (exitCode === 0) {
		log.info(`Emailed ${problems.length} ${compose === replicationEmail.composeFixed ? 'fixed ' : ''}replication problems.`);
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
	const canEmail = Boolean(smtp?.recipients?.length);
	const nodes = [...(peers || []), ...(externalPeers || [])];
	const selected = (canEmail ? selectProblems(problems, now) : []);
	if (selected.length && await sendEmail(module, smtp, selected, nodes, replicationEmail.composeProblems)) {
		const isReminder = selected.some((problem) => { return problem.emailedAt; });
		problems = problems.map((problem) => { return (selected.includes(problem) || (isReminder && problem.emailedAt) ? { ...problem, emailedAt: now } : problem); });
	}

	const fixed = (selected.length ? [] : selectFixed(problems));
	if (fixed.length && (!canEmail || await sendEmail(module, smtp, fixed, nodes, replicationEmail.composeFixed))) {
		problems = problems.filter((problem) => { return !fixed.includes(problem); });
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

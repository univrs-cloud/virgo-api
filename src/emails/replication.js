import * as emailHelpers from './helpers.js';

const PROBLEMS_NOTE = 'You get a reminder once a day until the problems are fixed.';
const FIXED_NOTE = 'You get no more reminders about these.';

const formatTime = (time) => {
	return new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeStyle: 'short' }).format(time);
};

const groupBy = (problems, keyOf) => {
	const groups = new Map();
	for (const problem of problems) {
		const key = JSON.stringify(keyOf(problem));
		groups.set(key, [...(groups.get(key) || []), problem]);
	}
	return [...groups.values()].sort((first, second) => { return first[0].nodeName.localeCompare(second[0].nodeName); });
};

const renderItems = async (group, label, timeOf) => {
	const items = [];
	for (const problem of group) {
		items.push(await emailHelpers.renderTemplate('replication_item', { title: emailHelpers.escapeHtml(problem.title), label, time: emailHelpers.escapeHtml(formatTime(timeOf(problem))) }));
	}
	return items.join('\n');
};

const composeProblems = async ({ to, hostname, problems }) => {
	const intro = `These are not replicating from ${hostname}:`;
	const sections = [];
	const groups = [];
	for (const group of groupBy(problems, (problem) => { return [problem.nodeName, problem.error]; })) {
		const { nodeName, error } = group[0];
		groups.push(await emailHelpers.renderTemplate('replication_group', {
			nodeName: emailHelpers.escapeHtml(nodeName),
			error: emailHelpers.escapeHtml(error),
			items: await renderItems(group, 'Failing since', (problem) => { return problem.since; })
		}));
		sections.push([`To ${nodeName}`, error, ...group.map(({ title, since }) => { return `- ${title}, failing since ${formatTime(since)}`; })].join('\n'));
	}
	return await emailHelpers.composeMessage({
		to,
		subject: `Replication problems on ${hostname}`,
		text: `${[intro, ...sections, PROBLEMS_NOTE].join('\n\n')}\n`,
		content: await emailHelpers.renderTemplate('replication', { intro: emailHelpers.escapeHtml(intro), groups: groups.join('\n'), note: PROBLEMS_NOTE })
	});
};

const composeFixed = async ({ to, hostname, problems }) => {
	const intro = `These are replicating from ${hostname} again:`;
	const sections = [];
	const groups = [];
	for (const group of groupBy(problems, (problem) => { return problem.nodeName; })) {
		const { nodeName } = group[0];
		groups.push(await emailHelpers.renderTemplate('replication_fixed_group', {
			nodeName: emailHelpers.escapeHtml(nodeName),
			items: await renderItems(group, 'Fixed on', (problem) => { return problem.fixedAt; })
		}));
		sections.push([`To ${nodeName}`, ...group.map(({ title, fixedAt }) => { return `- ${title}, fixed on ${formatTime(fixedAt)}`; })].join('\n'));
	}
	return await emailHelpers.composeMessage({
		to,
		subject: `Replication fixed on ${hostname}`,
		text: `${[intro, ...sections, FIXED_NOTE].join('\n\n')}\n`,
		content: await emailHelpers.renderTemplate('replication', { intro: emailHelpers.escapeHtml(intro), groups: groups.join('\n'), note: FIXED_NOTE })
	});
};

export {
	composeProblems,
	composeFixed
};

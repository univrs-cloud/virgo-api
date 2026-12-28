import * as emailHelpers from './helpers.js';

const REMINDER = 'You get a reminder once a day until the problems are fixed.';

const groupProblems = (problems) => {
	const groups = new Map();
	for (const problem of problems) {
		const key = JSON.stringify([problem.nodeName, problem.error]);
		groups.set(key, [...(groups.get(key) || []), problem]);
	}
	return [...groups.values()].sort((first, second) => { return first[0].nodeName.localeCompare(second[0].nodeName); });
};

const compose = async ({ to, hostname, problems }) => {
	const formatter = new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeStyle: 'short' });
	const intro = `These are not replicating from ${hostname}:`;
	const sections = [];
	const groups = [];
	for (const group of groupProblems(problems)) {
		const { nodeName, error } = group[0];
		const items = [];
		for (const { title, since } of group) {
			items.push(await emailHelpers.renderTemplate('replication_item', { title: emailHelpers.escapeHtml(title), since: emailHelpers.escapeHtml(formatter.format(since)) }));
		}
		groups.push(await emailHelpers.renderTemplate('replication_group', { nodeName: emailHelpers.escapeHtml(nodeName), error: emailHelpers.escapeHtml(error), items: items.join('\n') }));
		sections.push([`To ${nodeName}`, error, ...group.map(({ title, since }) => { return `- ${title}, failing since ${formatter.format(since)}`; })].join('\n'));
	}
	return await emailHelpers.composeMessage({
		to,
		subject: `Replication problems on ${hostname}`,
		text: `${[intro, ...sections, REMINDER].join('\n\n')}\n`,
		content: await emailHelpers.renderTemplate('replication', { intro: emailHelpers.escapeHtml(intro), groups: groups.join('\n'), reminder: REMINDER })
	});
};

export {
	compose
};

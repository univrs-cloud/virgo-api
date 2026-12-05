import { createWriteStream, promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import stream from 'stream';
import { promisify } from 'util';
import * as changeCase from 'change-case';
import DataService from '../../database/data_service.js';
import { assertShortcutHere } from '../../utils/shortcut_owner.js';

const streamPipeline = promisify(stream.pipeline);

const assertSubdomainFree = async (subdomain) => {
	const peers = ((await DataService.getConfiguration()).peers || []);
	const nodeNames = [os.hostname(), ...peers.map((peer) => { return peer.name; })].filter(Boolean).map((name) => { return name.toLowerCase(); });
	if (subdomain && nodeNames.includes(String(subdomain).toLowerCase())) {
		throw new Error(`'${subdomain}' is a node's name, choose another subdomain.`);
	}
};

const updateShortcut = async (job, module) => {
	const { config } = job.data;
	await assertSubdomainFree(config?.traefik?.subdomain);
	const existingShortcut = await DataService.getShortcut(config?.name);
	if (!existingShortcut) {
		throw new Error(`Shortcut not found.`);
	}

	await assertShortcutHere(existingShortcut.url);
	await assertShortcutHere(config?.url);
	await module.updateJobProgress(job, `${existingShortcut.title} shortcut is updating...`);
	let icon = existingShortcut.icon;
	if (config?.icon && config.icon !== '') {
		const iconFilename = config.icon.split('/').pop();
		const responseIcon = await fetch(config.icon);
		if (responseIcon.ok) {
			await fs.mkdir(module.shortcutIconsDir, { recursive: true });
			await streamPipeline(responseIcon.body, createWriteStream(path.join(module.shortcutIconsDir, iconFilename)));
			icon = iconFilename;
		}
	}
	const shortcut = {
		id: existingShortcut.id,
		name: config.name || changeCase.kebabCase(config.title),
		category: config.category,
		icon,
		title: config.title,
		url: config.url,
		traefik: config.traefik,
		order: existingShortcut.order
	};
	await DataService.setShortcut(shortcut);
	module.eventEmitter.emit('configured:updated');
	return `${existingShortcut.title} shortcut updated.`;
};

export default {
	name: 'update',
	commands: {
		'shortcut:update': { job: 'shortcut:update' }
	},
	jobs: {
		'shortcut:update': updateShortcut
	}
};

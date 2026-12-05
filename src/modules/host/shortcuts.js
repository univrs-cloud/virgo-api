import { promises as fs } from 'fs';
import path from 'path';
import DataService from '../../database/data_service.js';
import * as discovery from './discovery.js';
import * as traefikConfig from '../../utils/traefik_config.js';
import { holdsAddress } from '../../utils/network.js';
import { getShortcutOwner, readReceivedShortcuts } from '../../utils/shortcut_owner.js';
import { createLog } from '../../utils/log.js';

const log = createLog('host:shortcuts');

const ICONS_DIR = '/messier/.config/assets/img/shortcuts';
const NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,127}$/i;
const ICON_PATTERN = /^[a-z0-9][a-z0-9._-]{0,254}$/i;
const SUBDOMAIN_PATTERN = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/i;

let hostModule = null;
let syncing = false;
let syncAgain = false;
const sent = new Map();

const holdsVirtualIp = async () => {
	const { virtualIp } = await DataService.getConfiguration();
	return Boolean(virtualIp?.address && await holdsAddress(virtualIp.address));
};

const describe = (shortcut) => {
	return {
		name: shortcut.name,
		category: shortcut.category,
		title: shortcut.title,
		icon: shortcut.icon,
		url: shortcut.url,
		traefik: (shortcut.traefik ? {
			subdomain: shortcut.traefik.subdomain,
			backendUrl: shortcut.traefik.backendUrl,
			isAuthRequired: Boolean(shortcut.traefik.isAuthRequired),
			isEnabled: (shortcut.traefik.isEnabled !== false)
		} : null)
	};
};

const readClusterShortcuts = async () => {
	const shortcuts = await DataService.getShortcuts();
	const owners = await Promise.all(shortcuts.map((shortcut) => { return getShortcutOwner(shortcut.url); }));
	return shortcuts.filter((shortcut, index) => { return !owners[index]; }).map(describe);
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
			const payload = { shortcuts: await readClusterShortcuts() };
			const digest = JSON.stringify(payload);
			for (const peer of peers.filter((entry) => { return visible.has(entry.id) && sent.get(entry.id) !== digest; })) {
				sent.set(peer.id, digest);
				try {
					await hostModule.getPlugin('peer').call(peer.id, 'shortcuts:sync', payload);
					log.info(`Sent the cluster shortcuts to ${peer.name || peer.address}.`);
				} catch (error) {
					sent.delete(peer.id);
					log.warn(`Could not send the cluster shortcuts to ${peer.name || peer.address}:`, error);
				}
			}
		} while (syncAgain);
	} catch (error) {
		log.warn('Could not send the cluster shortcuts:', error);
	} finally {
		syncing = false;
	}
};

const readIncoming = (payload) => {
	return (Array.isArray(payload?.shortcuts) ? payload.shortcuts : []).filter((shortcut) => {
		return NAME_PATTERN.test(String(shortcut?.name || ''))
			&& (!shortcut.icon || ICON_PATTERN.test(String(shortcut.icon)))
			&& (!shortcut.traefik || (SUBDOMAIN_PATTERN.test(String(shortcut.traefik.subdomain || '')) && /^https?:\/\//i.test(String(shortcut.traefik.backendUrl || ''))));
	}).map(describe);
};

const fetchIcon = async (peer, icon) => {
	const iconPath = path.join(ICONS_DIR, icon);
	if (await fs.access(iconPath).then(() => { return true; }, () => { return false; })) {
		return;
	}

	const answer = await hostModule.getPlugin('peer').call(peer.id, 'shortcuts:icon', { icon });
	if (typeof answer?.data !== 'string') {
		throw new Error(`${peer.name || peer.address} did not send the icon ${icon}.`);
	}

	await fs.mkdir(ICONS_DIR, { recursive: true });
	await fs.writeFile(iconPath, Buffer.from(answer.data, 'base64'));
};

const apply = async (peer, incoming) => {
	const local = await DataService.getShortcuts();
	const configured = await DataService.getConfigured();
	const previous = await readReceivedShortcuts();
	const applied = [];
	for (const shortcut of incoming) {
		const existing = local.find((entry) => { return entry.name === shortcut.name; });
		if (await getShortcutOwner(shortcut.url) || (existing && await getShortcutOwner(existing.url))) {
			log.warn(`Skipped the shortcut ${shortcut.name} from ${peer.name || peer.address}: its address or the one here belongs to a node.`);
			continue;
		}

		applied.push(shortcut.name);
		if (shortcut.icon) {
			try {
				await fetchIcon(peer, shortcut.icon);
			} catch (error) {
				log.warn(`Could not take the icon of the shortcut ${shortcut.name}:`, error);
			}
		}

		if (existing && JSON.stringify(describe(existing)) === JSON.stringify(shortcut)) {
			continue;
		}

		const order = configured.find((entry) => { return entry.type === 'shortcut' && entry.name === shortcut.name; })?.order;
		await DataService.setShortcut({ id: existing?.id, ...shortcut });
		if (shortcut.traefik) {
			await traefikConfig.setEnabled(shortcut.traefik.subdomain, shortcut.traefik.isEnabled);
		}

		if (existing && existing.category === shortcut.category && Number.isInteger(order)) {
			await DataService.setItemOrder(existing.id, 'shortcut', order);
		}
	}

	for (const name of previous.filter((entry) => { return !applied.includes(entry); })) {
		const existing = local.find((entry) => { return entry.name === name; });
		if (existing && !await getShortcutOwner(existing.url)) {
			await DataService.deleteShortcut(name);
		}
	}

	await DataService.setConfiguration('receivedShortcuts', applied);
};

const receive = async (peer, payload) => {
	if (await holdsVirtualIp()) {
		return { status: 'failed', message: 'This node holds the virtual IP and keeps its own shortcuts.' };
	}

	const sender = discovery.discover().find((node) => { return node.id === peer.id; });
	if (!sender?.holdsVirtualIp) {
		return { status: 'failed', message: 'Shortcuts are only taken from the node holding the virtual IP.' };
	}

	try {
		await apply(peer, readIncoming(payload));
	} catch (error) {
		log.warn(`Could not take the cluster shortcuts from ${peer.name || peer.address}:`, error);
		return { status: 'failed', message: 'The shortcuts could not be applied.' };
	}

	hostModule.eventEmitter.emit('configured:updated');
	return { status: 'ok' };
};

const readIcon = async (payload) => {
	const icon = String(payload?.icon || '');
	if (!ICON_PATTERN.test(icon)) {
		return { status: 'failed', message: 'No such icon.' };
	}

	try {
		return { status: 'ok', data: (await fs.readFile(path.join(ICONS_DIR, icon))).toString('base64') };
	} catch (error) {
		return { status: 'failed', message: 'No such icon.' };
	}
};

const register = (module) => {
	hostModule = module;
	sync();
	module.eventEmitter
		.on('configured:updated', () => {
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
		});
};

export default {
	name: 'shortcuts',
	register,
	receive,
	readIcon
};

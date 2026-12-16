import { promises as fs } from 'fs';
import path from 'path';
import DataService from '../../database/data_service.js';
import * as discovery from './discovery.js';
import { holdsVirtualIp } from '../../utils/virtual_ip.js';
import { POOL_SETTINGS_DIR, RECEIVED_SETTINGS_DIR, REPLICAS_SETTINGS_DIR } from '../../utils/pool.js';
import { createLog } from '../../utils/log.js';

const log = createLog('host:users');

const USERS_FILE = 'users.json';
const USERNAME_PATTERN = /^[a-z_][a-z0-9_.-]{0,31}$/i;

let hostModule = null;
let syncing = false;
let syncAgain = false;
const sent = new Map();

const readUsers = async () => {
	try {
		const records = JSON.parse(await fs.readFile(path.join(POOL_SETTINGS_DIR, USERS_FILE), 'utf8'));
		return (Array.isArray(records) ? records : null);
	} catch (error) {
		return null;
	}
};

const writeUsers = async (directory, records) => {
	await fs.mkdir(directory, { recursive: true, mode: 0o700 });
	const file = path.join(directory, USERS_FILE);
	const temporary = `${file}.tmp`;
	await fs.writeFile(temporary, `${JSON.stringify(records, null, '\t')}\n`, { encoding: 'utf8', mode: 0o600 });
	await fs.rename(temporary, file);
};

const readIncoming = (payload) => {
	return (Array.isArray(payload?.users) ? payload.users : []).filter((record) => {
		return (typeof record?.username === 'string' && USERNAME_PATTERN.test(record.username));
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
			const { peers, externalPeers } = await DataService.getConfiguration();
			const recipients = (externalPeers || []).filter((peer) => { return peer.role === 'recipient'; });
			if (!(peers || []).length && !recipients.length) {
				sent.clear();
				continue;
			}

			const users = await readUsers();
			if (!users || !await holdsVirtualIp()) {
				sent.clear();
				continue;
			}

			const visible = new Set(discovery.discover().map((node) => { return node.id; }));
			const payload = { users };
			const digest = JSON.stringify(payload);
			for (const peer of [...(peers || []).filter((entry) => { return visible.has(entry.id); }), ...recipients].filter((entry) => { return sent.get(entry.id) !== digest; })) {
				sent.set(peer.id, digest);
				try {
					await hostModule.getPlugin('peer').call(peer.id, 'users:sync', payload);
					log.info(`Sent the users to ${peer.name || peer.address}.`);
				} catch (error) {
					sent.delete(peer.id);
					log.warn(`Could not send the users to ${peer.name || peer.address}:`, error);
				}
			}
		} while (syncAgain);
	} catch (error) {
		log.warn('Could not send the users:', error);
	} finally {
		syncing = false;
	}
};

const receive = async (peer, payload) => {
	if (await holdsVirtualIp()) {
		return { status: 'failed', message: 'This node holds the virtual IP and keeps its own users.' };
	}

	const sender = discovery.discover().find((node) => { return node.id === peer.id; });
	if (!sender?.holdsVirtualIp) {
		return { status: 'failed', message: 'Users are only taken from the node holding the virtual IP.' };
	}

	try {
		await writeUsers(RECEIVED_SETTINGS_DIR, readIncoming(payload));
	} catch (error) {
		log.warn(`Could not keep the users from ${peer.name || peer.address}:`, error);
		return { status: 'failed', message: 'The users could not be kept.' };
	}

	hostModule.eventEmitter.emit('users:received');
	return { status: 'ok' };
};

const keep = async (peer, payload) => {
	try {
		await writeUsers(path.join(REPLICAS_SETTINGS_DIR, peer.id), readIncoming(payload));
	} catch (error) {
		log.warn(`Could not keep the users from ${peer.name || peer.address}:`, error);
		return { status: 'failed', message: 'The users could not be kept.' };
	}

	return { status: 'ok' };
};

const register = (module) => {
	hostModule = module;
	sync();
	module.eventEmitter
		.on('users:file:updated', () => {
			sync();
		})
		.on('host:peers:updated', () => {
			sync();
		})
		.on('host:peers:external:updated', () => {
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
	name: 'users',
	register,
	receive,
	keep
};

import { promises as fs } from 'fs';
import path from 'path';
import * as discovery from './discovery.js';
import { holdsVirtualIp } from '../../utils/virtual_ip.js';
import { createPeerSync, visiblePeers, externalRecipients } from '../../utils/peer_sync.js';
import { writeFileAtomic } from '../../utils/atomic_file.js';
import { POOL_SETTINGS_DIR, RECEIVED_SETTINGS_DIR, REPLICAS_SETTINGS_DIR } from '../../utils/pool.js';
import { createLog } from '../../utils/log.js';

const log = createLog('host:users');

const USERS_FILE = 'users.json';
const USERNAME_PATTERN = /^[a-z_][a-z0-9_.-]{0,31}$/i;

let hostModule = null;

const readUsers = async () => {
	try {
		const records = JSON.parse(await fs.readFile(path.join(POOL_SETTINGS_DIR, USERS_FILE), 'utf8'));
		return (Array.isArray(records) ? records : null);
	} catch (error) {
		return null;
	}
};

const writeUsers = async (directory, records) => {
	await writeFileAtomic(path.join(directory, USERS_FILE), `${JSON.stringify(records, null, '\t')}\n`);
};

const sync = createPeerSync({
	log,
	label: 'the users',
	event: 'users:sync',
	recipients: (configuration, visible) => { return [...visiblePeers(configuration, visible), ...externalRecipients(configuration)]; },
	buildPayload: async () => {
		const users = await readUsers();
		return (users ? { users } : null);
	},
	discover: () => { return discovery.discover(); },
	call: (peerId, event, payload) => { return hostModule.getPlugin('peer').call(peerId, event, payload); }
});

const readIncoming = (payload) => {
	return (Array.isArray(payload?.users) ? payload.users : []).filter((record) => {
		return (typeof record?.username === 'string' && USERNAME_PATTERN.test(record.username));
	});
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

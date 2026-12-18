import { promises as fs } from 'fs';
import path from 'path';
import { writeFileAtomic } from '../../utils/atomic_file.js';
import { NODE_CONFIG_DIR, RECEIVED_SETTINGS_DIR, REPLICAS_SETTINGS_DIR } from '../../utils/pool.js';
import { createLog } from '../../utils/log.js';

const log = createLog('host:users');

const USERS_FILE = 'users.json';
const USERNAME_PATTERN = /^[a-z_][a-z0-9_.-]{0,31}$/i;

let hostModule = null;

const readUsers = async () => {
	try {
		const records = JSON.parse(await fs.readFile(path.join(NODE_CONFIG_DIR, USERS_FILE), 'utf8'));
		return (Array.isArray(records) ? records : null);
	} catch (error) {
		return null;
	}
};

const writeUsers = async (directory, records) => {
	await writeFileAtomic(path.join(directory, USERS_FILE), `${JSON.stringify(records, null, '\t')}\n`);
};

const buildPayload = async () => {
	const users = await readUsers();
	return (users ? { users } : null);
};

const readIncoming = (payload) => {
	return (Array.isArray(payload?.users) ? payload.users : []).filter((record) => {
		return (typeof record?.username === 'string' && USERNAME_PATTERN.test(record.username));
	});
};

const receive = async (peer, payload) => {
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
};

export default {
	name: 'users',
	register,
	buildPayload,
	receive,
	keep
};

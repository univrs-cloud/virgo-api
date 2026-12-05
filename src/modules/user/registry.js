import crypto from 'crypto';
import fs from 'fs/promises';
import path from 'path';
import { execa } from 'execa';
import * as yaml from 'js-yaml';
import linuxSysUser from 'linux-sys-user';
import DataService from '../../database/data_service.js';
import { holdsAddress } from '../../utils/network.js';
import { createLog } from '../../utils/log.js';

const log = createLog('user:registry');

const linuxUser = linuxSysUser.promise();
const POOL_NAME = 'messier';
const CONFIG_PATH = `/${POOL_NAME}/.config`;
const USERS_PATH = path.join(CONFIG_PATH, 'users.json');
const SHADOW_PATH = '/etc/shadow';
const OWNER_UID = 1000;
const MAX_UID = 10000;
const SAMBA_PASSWORD_PATTERN = /^[0-9a-f]{32}$/i;
const NOLOGIN_SHELL = '/usr/sbin/nologin';

const poolExists = async () => {
	const { exitCode } = await execa('zpool', ['list', '-j', '-o', 'name', POOL_NAME], { reject: false });
	return exitCode === 0;
};

const readAutheliaUsers = async (module) => {
	try {
		return yaml.load(await fs.readFile(module.autheliaUsersFile, 'utf8'))?.users || {};
	} catch (error) {
		return {};
	}
};

const readShadowPasswords = async () => {
	const content = await fs.readFile(SHADOW_PATH, 'utf8');
	return Object.fromEntries(content.split('\n').map((line) => { return line.split(':'); }).filter((fields) => { return fields.length > 1; }).map(([username, password]) => {
		return [username, (password || null)];
	}));
};

const readSambaUsers = async () => {
	const { stdout } = await execa('pdbedit', ['-L', '-w'], { reject: false });
	return Object.fromEntries(stdout.split('\n').map((line) => { return line.split(':'); }).filter((fields) => {
		return SAMBA_PASSWORD_PATTERN.test(String(fields[3] || ''));
	}).map(([username, , , password, flags]) => {
		return [username, { password, disabled: String(flags || '').includes('D') }];
	}));
};

const readLinuxUsers = async () => {
	return (await linuxUser.getUsers()).filter((user) => {
		return user.uid > OWNER_UID && user.uid <= MAX_UID;
	});
};

const buildUserRecords = async (module) => {
	const linuxUsers = await readLinuxUsers();
	const shadowPasswords = await readShadowPasswords();
	const sambaUsers = await readSambaUsers();
	const autheliaUsers = await readAutheliaUsers(module);
	
	return linuxUsers.map((user) => {
		const autheliaUser = autheliaUsers[user.username];
		return {
			username: user.username,
			uid: user.uid,
			linux: {
				fullname: user.fullname || '',
				password: (shadowPasswords[user.username] || null)
			},
			samba: (sambaUsers[user.username] || null),
			authelia: (autheliaUser ? {
				password: autheliaUser.password,
				displayname: autheliaUser.displayname,
				email: autheliaUser.email,
				groups: (autheliaUser.groups || []),
				disabled: Boolean(autheliaUser.disabled)
			} : null)
		};
	});
};

const writeUsersFile = async (module) => {
	await fs.mkdir(CONFIG_PATH, { recursive: true, mode: 0o700 });
	const temporary = `${USERS_PATH}.tmp`;
	await fs.writeFile(temporary, `${JSON.stringify(await buildUserRecords(module), null, '\t')}\n`, { encoding: 'utf8', mode: 0o600 });
	await fs.rename(temporary, USERS_PATH);
};

const updateUsersFile = async (module) => {
	if (!await poolExists()) {
		return;
	}

	try {
		await writeUsersFile(module);
	} catch (error) {
		log.error('Could not write the users file:', error);
	}
};

const holdsVirtualIp = async () => {
	const { virtualIp } = await DataService.getConfiguration();
	return Boolean(virtualIp?.address && await holdsAddress(virtualIp.address));
};

const readUsersFile = async () => {
	try {
		const records = JSON.parse(await fs.readFile(USERS_PATH, 'utf8'));
		return (Array.isArray(records) ? records : []);
	} catch (error) {
		return [];
	}
};

const restoreUser = async (record, linuxUsers) => {
	const uid = Number(record?.uid);
	if (!record?.username || !Number.isInteger(uid) || uid <= OWNER_UID || uid > MAX_UID) {
		return false;
	}

	if (linuxUsers.some((user) => { return user.username.toLowerCase() === String(record.username).toLowerCase() || user.uid === uid; })) {
		return false;
	}

	await execa('useradd', [
		'--no-create-home',
		'--shell', NOLOGIN_SHELL,
		'--uid', String(uid),
		'--comment', String(record.linux?.fullname || ''),
		...(record.linux?.password ? ['--password', record.linux.password] : []),
		record.username
	]);
	if (SAMBA_PASSWORD_PATTERN.test(String(record.samba?.password || ''))) {
		const password = crypto.randomBytes(32).toString('hex');
		await execa('smbpasswd', ['-s', '-a', record.username], { input: `${password}\n${password}\n` });
		await execa('pdbedit', ['-u', record.username, '--set-nt-hash', record.samba.password]);
		if (record.samba.disabled) {
			await execa('smbpasswd', ['-d', record.username]);
		}
	}

	return true;
};

const restoreUsers = async (module) => {
	const records = await readUsersFile();
	if (!records.length || !await holdsVirtualIp()) {
		return;
	}

	const linuxUsers = await readLinuxUsers();
	let restored = 0;
	for (const record of records) {
		try {
			if (await restoreUser(record, linuxUsers)) {
				restored++;
			}
		} catch (error) {
			log.error(`Could not restore user ${record?.username}:`, error);
		}
	}

	if (restored) {
		log.info(`Restored ${restored} users from the pool.`);
		module.eventEmitter.emit('users:updated');
	}
};

const register = (module) => {
	module.eventEmitter.on('users:updated', () => {
		updateUsersFile(module);
	});
	module.eventEmitter.on('host:storage:prepared', () => {
		restoreUsers(module);
	});
	updateUsersFile(module);
};

export default {
	name: 'registry',
	register
};

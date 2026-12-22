import crypto from 'crypto';
import fs from 'fs/promises';
import path from 'path';
import { execa } from 'execa';
import * as yaml from 'js-yaml';
import linuxSysUser from 'linux-sys-user';
import * as virtualIpUtils from '../../utils/virtual_ip.js';
import * as twoFactorUtils from '../../utils/two_factor.js';
import * as atomicFileUtils from '../../utils/atomic_file.js';
import * as poolUtils from '../../utils/pool.js';
import * as ownerUtils from '../../utils/owner.js';
import { createLog } from '../../utils/log.js';

const log = createLog('user:registry');

const linuxUser = linuxSysUser.promise();
const USERS_PATH = path.join(poolUtils.NODE_CONFIG_DIR, 'users.json');
const RECEIVED_USERS_PATH = path.join(poolUtils.RECEIVED_SETTINGS_DIR, 'users.json');
const SHADOW_PATH = '/etc/shadow';
const MAX_UID = 10000;
const SAMBA_PASSWORD_PATTERN = /^[0-9a-f]{32}$/i;
const NOLOGIN_SHELL = '/usr/sbin/nologin';

let isHolder = null;
let importing = Promise.resolve();

const poolExists = async () => {
	const { exitCode } = await execa('zpool', ['list', '-j', '-o', 'name', poolUtils.POOL_NAME], { reject: false });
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
		return user.uid > ownerUtils.OWNER_UID && user.uid <= MAX_UID;
	});
};

const readRecoveryCodes = async () => {
	try {
		const records = JSON.parse(await fs.readFile(twoFactorUtils.RECOVERY_CODES_PATH, 'utf8'));
		return ((records && typeof records === 'object' && !Array.isArray(records)) ? records : {});
	} catch (error) {
		return {};
	}
};

const readTwoFactor = async (usernames) => {
	const recoveryCodes = await readRecoveryCodes();
	try {
		const settings = {};
		for (const username of usernames) {
			settings[username] = { secret: await twoFactorUtils.readSecret(username), recoveryCodes: (recoveryCodes[username.toLowerCase()] ?? null) };
		}

		return settings;
	} catch (error) {
		log.warn('Could not read the two-factor secrets:', error);
		return null;
	}
};

const buildUserRecords = async (module) => {
	const linuxUsers = await readLinuxUsers();
	const shadowPasswords = await readShadowPasswords();
	const sambaUsers = await readSambaUsers();
	const autheliaUsers = await readAutheliaUsers(module);
	const twoFactorSettings = await readTwoFactor(linuxUsers.map((user) => { return user.username; }));
	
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
			} : null),
			twoFactor: twoFactorSettings?.[user.username]
		};
	});
};

const writeUsersFile = async (module) => {
	await atomicFileUtils.writeFileAtomic(USERS_PATH, `${JSON.stringify(await buildUserRecords(module), null, '\t')}\n`);
};

const updateUsersFile = async (module) => {
	if (!await poolExists()) {
		return;
	}

	try {
		await writeUsersFile(module);
		module.eventEmitter.emit('users:file:updated');
	} catch (error) {
		log.error('Could not write the users file:', error);
	}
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
	if (!record?.username || !Number.isInteger(uid) || uid <= ownerUtils.OWNER_UID || uid > MAX_UID) {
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
	if (!records.length || !await virtualIpUtils.holdsVirtualIp()) {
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

const readReceivedUsers = async () => {
	try {
		const records = JSON.parse(await fs.readFile(RECEIVED_USERS_PATH, 'utf8'));
		return (Array.isArray(records) ? records : []);
	} catch (error) {
		return [];
	}
};

const setSambaUser = async (record, isNew) => {
	if (!SAMBA_PASSWORD_PATTERN.test(record.samba?.password ?? '')) {
		return;
	}

	if (isNew) {
		const password = crypto.randomBytes(32).toString('hex');
		await execa('smbpasswd', ['-s', '-a', record.username], { input: `${password}\n${password}\n` });
	}

	await execa('pdbedit', ['-u', record.username, '--set-nt-hash', record.samba.password]);
	await execa('smbpasswd', [(record.samba.disabled ? '-d' : '-e'), record.username]);
};

const importUser = async (record, linuxUsers, sambaUsers) => {
	const existing = linuxUsers.find((user) => { return user.username.toLowerCase() === record.username.toLowerCase(); });
	const passwordArguments = (record.linux?.password ? ['--password', record.linux.password] : []);
	if (existing) {
		await execa('usermod', ['--comment', record.linux?.fullname ?? '', ...passwordArguments, existing.username]);
	} else {
		const uid = Number(record.uid);
		const isUidFree = (Number.isInteger(uid) && uid > ownerUtils.OWNER_UID && uid <= MAX_UID && !linuxUsers.some((user) => { return user.uid === uid; }));
		await execa('useradd', ['--no-create-home', '--shell', NOLOGIN_SHELL, ...(isUidFree ? ['--uid', String(uid)] : []), '--comment', record.linux?.fullname ?? '', ...passwordArguments, record.username]);
	}

	await setSambaUser(record, !sambaUsers[record.username]);
};

const removeUser = async (username) => {
	await execa('smbpasswd', ['-s', '-x', username], { reject: false });
	await execa('userdel', [username]);
};

const writeAutheliaUsers = async (module, records) => {
	const content = (yaml.load(await fs.readFile(module.autheliaUsersFile, 'utf8')) || {});
	const owner = (await linuxUser.getUsers()).find((user) => { return user.uid === ownerUtils.OWNER_UID; });
	const users = Object.fromEntries(Object.entries(content.users || {}).filter(([username]) => { return username === owner?.username; }));
	for (const record of records.filter((entry) => { return entry.authelia; })) {
		users[record.username] = {
			displayname: record.authelia.displayname,
			password: record.authelia.password,
			email: record.authelia.email,
			groups: record.authelia.groups,
			disabled: record.authelia.disabled
		};
	}

	await fs.writeFile(module.autheliaUsersFile, yaml.dump({ ...content, users }, { indent: 2 }), 'utf8');
};

const importTwoFactor = async (records) => {
	const known = records.filter((record) => { return record.twoFactor !== undefined; });
	if (!known.length) {
		return;
	}

	const recoveryCodes = Object.fromEntries(Object.entries(await readRecoveryCodes()).filter(([username]) => {
		return !known.some((record) => { return record.username.toLowerCase() === username; });
	}));
	for (const record of known) {
		try {
			if (record.twoFactor?.secret) {
				await twoFactorUtils.saveSecret(record.username, record.twoFactor.secret);
			} else {
				await twoFactorUtils.deleteSecret(record.username);
			}
		} catch (error) {
			log.warn(`Could not set the two-factor secret of ${record.username}:`, error);
		}

		if (record.twoFactor?.recoveryCodes) {
			recoveryCodes[record.username.toLowerCase()] = record.twoFactor.recoveryCodes;
		}
	}

	await atomicFileUtils.writeFileAtomic(twoFactorUtils.RECOVERY_CODES_PATH, `${JSON.stringify(recoveryCodes, null, '\t')}\n`);
};

const importReceivedUsers = async (module) => {
	const records = await readReceivedUsers();
	if (!records.length) {
		return;
	}

	log.info(`This node took over the virtual IP; importing ${records.length} users.`);
	const linuxUsers = await readLinuxUsers();
	const sambaUsers = await readSambaUsers();
	for (const user of linuxUsers.filter((entry) => { return !records.some((record) => { return record.username.toLowerCase() === entry.username.toLowerCase(); }); })) {
		try {
			await removeUser(user.username);
		} catch (error) {
			log.error(`Could not remove user ${user.username}:`, error);
		}
	}

	const remainingUsers = await readLinuxUsers();
	for (const record of records) {
		try {
			await importUser(record, remainingUsers, sambaUsers);
		} catch (error) {
			log.error(`Could not import user ${record.username}:`, error);
		}
	}

	try {
		await writeAutheliaUsers(module, records);
	} catch (error) {
		log.error('Could not write the Authelia users:', error);
	}

	try {
		await importTwoFactor(records);
	} catch (error) {
		log.error('Could not import the two-factor settings:', error);
	}

	await fs.rm(RECEIVED_USERS_PATH, { force: true });
	module.eventEmitter.emit('users:updated');
};

const queueImport = (module) => {
	importing = importing.then(() => { return importReceivedUsers(module); }).catch((error) => {
		log.error('Could not import the received users:', error);
	});
	return importing;
};

const followVirtualIp = async (module) => {
	const holds = await virtualIpUtils.holdsVirtualIp();
	if (holds && isHolder === false) {
		await queueImport(module);
	}

	isHolder = holds;
};

const register = (module) => {
	module.eventEmitter.on('users:updated', () => {
		updateUsersFile(module);
	});
	module.eventEmitter.on('host:storage:prepared', () => {
		restoreUsers(module);
	});
	module.eventEmitter.on('host:network:virtualIp:updated', () => {
		followVirtualIp(module);
	});
	module.eventEmitter.on('cluster:state:adopted', async () => {
		if (await virtualIpUtils.holdsVirtualIp()) {
			queueImport(module);
		}
	});
	virtualIpUtils.alreadyHeldVirtualIp().then((holds) => { isHolder = holds; });
	updateUsersFile(module);
};

export default {
	name: 'registry',
	register
};

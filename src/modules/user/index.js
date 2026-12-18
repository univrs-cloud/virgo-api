import fs from 'fs/promises';
import path from 'path';
import { execa } from 'execa';
import * as yaml from 'js-yaml';
import linuxSysUser from 'linux-sys-user';
import BaseModule from '../base.js';
import * as ownerUtils from '../../utils/owner.js';
import * as virtualIpUtils from '../../utils/virtual_ip.js';
import * as poolUtils from '../../utils/pool.js';
import { createLog } from '../../utils/log.js';

const log = createLog('user');

const linuxUser = linuxSysUser.promise();
const ROLE_CHECK_INTERVAL = 30000;

const roleOf = (socket) => {
	if (!socket.isAuthenticated) {
		return null;
	}

	return (socket.isAdmin ? 'admin' : 'user');
};

class UserModule extends BaseModule {
	#autheliaUsersFile = `${poolUtils.APPS_DIR}/authelia/config/users.yml`;
	#cost = 12;

	constructor() {
		super('user');

		this.declareState({
			users: {
				event: 'users',
				audience: 'authenticated',
				perSocket: true,
				when: (value) => { return Boolean(value); },
				project: (users, tier, socket) => {
					return (tier === 'admin' ? users : this.toArray(users).filter((user) => { return user.username === socket.username; }));
				}
			}
		});

		(async () => {
			await this.#loadUsers();
			this.#emitUsers();
		})();
		
		this.eventEmitter
			.on('users:updated', async () => {
				await this.#loadUsers();
				this.#emitUsers();
			})
			.on('host:storage:prepared', async () => {
				await this.#loadUsers();
				this.#emitUsers();
			})
			.on('users:received', async () => {
				await this.#loadUsers();
				this.#emitUsers();
			})
			.on('host:network:virtualIp:updated', async () => {
				await this.#loadUsers();
				this.#emitUsers();
			});
	}

	onConnection(socket) {
		socket.emit('user:role', roleOf(socket));
		socket.data.roleCheck = setInterval(() => { roleOf(socket); }, ROLE_CHECK_INTERVAL);
	}

	onTierChange(socket) {
		socket.emit('user:role', roleOf(socket));
	}

	onDisconnect(socket) {
		clearInterval(socket.data.roleCheck);
	}

	get autheliaUsersFile() {
		return this.#autheliaUsersFile;
	}

	get cost() {
		return this.#cost;
	}

	async setSambaUserPassword(username, password) {
		try {
			const proc = execa('smbpasswd', ['-s', '-a', username]);
			proc.stdin.write(`${password}\n${password}\n`);
			proc.stdin.end();
			await proc;
		} catch (error) {
			log.error(error);
		}
	}

	async toggleAutheliaUserLock(username, status) {
		const fileContents = await fs.readFile(this.autheliaUsersFile, { encoding: 'utf8', flag: 'r' });
		let autheliaUsersConfig = yaml.load(fileContents);
		if (autheliaUsersConfig.users && autheliaUsersConfig.users[username]) {
			autheliaUsersConfig.users[username].disabled = status;
			const updatedYaml = yaml.dump(autheliaUsersConfig, { indent: 2 });
			await fs.writeFile(this.autheliaUsersFile, updatedYaml, 'utf8');
		}
	}

	async #loadUsers() {
		try {
			// Authelia lives on the pool and is installed during setup, so its user file is missing on a
			// fresh node — and unreadable whenever the pool is not mounted. The system accounts are the
			// truth about who exists either way, so a missing file costs the enrichment, not the list.
			let autheliaUsersConfig = null;
			try {
				const fileContents = await fs.readFile(this.autheliaUsersFile, { encoding: 'utf8', flag: 'r' });
				autheliaUsersConfig = yaml.load(fileContents);
			} catch (error) {}
			let users = await linuxUser.getUsers();
			let groups = await linuxUser.getGroups();
			users = users
				.filter((user) => {
					return user.uid >= 1000 && user.uid <= 10000;
				})
				.map((user) => {
					user.isOwner = (user.uid === ownerUtils.OWNER_UID);
					user.isDisabled = false;
					user.groups = groups.filter((group) => { return group.gid === user.gid });
					user.email = null;
					const autheliaUser = autheliaUsersConfig?.users?.[user.username];
					if (autheliaUser) {
						user.isDisabled = autheliaUser.disabled;
						user.groups = [...user.groups, ...(autheliaUser.groups || [])];
						user.email = autheliaUser.email;
					}
					return user;
				});
			const received = await this.#readReceivedUsers();
			if (received.length && !await virtualIpUtils.holdsVirtualIp()) {
				users = [...users.filter((user) => { return user.isOwner; }), ...received.map((record) => {
					return {
						username: record.username,
						uid: record.uid,
						fullname: (record.linux?.fullname ?? ''),
						isOwner: false,
						isReplicated: true,
						isDisabled: Boolean(record.authelia?.disabled),
						groups: (record.authelia?.groups ?? []),
						email: (record.authelia?.email ?? null)
					};
				})];
			}
			this.setState('users', users);
		} catch (error) {
			this.setState('users', false);
		}
	}

	async #readReceivedUsers() {
		try {
			const records = JSON.parse(await fs.readFile(path.join(poolUtils.RECEIVED_SETTINGS_DIR, 'users.json'), 'utf8'));
			return (Array.isArray(records) ? records : []);
		} catch (error) {
			return [];
		}
	}

	#emitUsers() {
		this.emitState('users');
	}
}

export default () => {
	return new UserModule();
};

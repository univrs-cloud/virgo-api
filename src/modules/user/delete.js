import fs from 'fs/promises';
import { execa } from 'execa';
import * as yaml from 'js-yaml';
import linuxSysUser from 'linux-sys-user';
import ini from 'ini';
import * as ownerUtils from '../../utils/owner.js';

const linuxUser = linuxSysUser.promise();
const deleteUser = async (job, module) => {
	const { config } = job.data;
	const user = module.toArray(module.getState('users')).find((user) => { return user.username === config.username; });
	if (!user) {
		throw new Error(`User ${config.username} not found.`);
	}

	if (user.uid === ownerUtils.OWNER_UID) {
		throw new Error(`Owner cannot be deleted.`);
	}

	const shares = await findShares();
	if (shares.length) {
		throw new Error(`${config.username} still has access to ${shares.join(', ')}. Remove that access before deleting.`);
	}

	await module.updateJobProgress(job, `Deleting Authelia user ${config.username}...`);
	await deleteAutheliaUser();
	await module.updateJobProgress(job, `Deleting SMB user ${config.username}...`);
	await execa('smbpasswd', ['-s', '-x', config.username]);
	await module.updateJobProgress(job, `Deleting system user ${config.username}...`);
	await linuxUser.removeUser(config.username);
	module.eventEmitter.emit('user:deleted', { username: config.username });
	module.eventEmitter.emit('users:updated');
	return `User ${config.username} deleted.`

	async function findShares() {
		const response = await execa('testparm', ['-s', '-l']);
		const shares = ini.parse(response.stdout);
		delete shares.global;
		return Object.entries(shares).filter(([, share]) => {
			return share['valid users']?.split(/[\s,]+/).some((validUser) => { return validUser.toLowerCase() === config.username.toLowerCase(); });
		}).map(([name, share]) => {
			return `${share.comment || name} (${(share['fruit:time machine'] === 'yes' ? 'backup disk' : 'folder')})`;
		});
	}

	async function deleteAutheliaUser() {
		const fileContents = await fs.readFile(module.autheliaUsersFile, { encoding: 'utf8', flag: 'r' });
		let autheliaUsersConfig = yaml.load(fileContents);
		if (autheliaUsersConfig.users && autheliaUsersConfig.users[config.username]) {
			delete autheliaUsersConfig.users[config.username];
			const updatedYaml = yaml.dump(autheliaUsersConfig, { indent: 2 });
			await fs.writeFile(module.autheliaUsersFile, updatedYaml, 'utf8');
		}
	}
};

export default {
	name: 'delete',
	commands: {
		'user:delete': { job: 'user:delete' }
	},
	jobs: {
		'user:delete': deleteUser
	}
};

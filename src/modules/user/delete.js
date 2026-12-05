import fs from 'fs/promises';
import { execa } from 'execa';
import * as yaml from 'js-yaml';
import linuxSysUser from 'linux-sys-user';
import { OWNER_UID } from '../../utils/owner.js';

const linuxUser = linuxSysUser.promise();
const deleteUser = async (job, module) => {
	const { config } = job.data;
	const user = module.toArray(module.getState('users')).find((user) => { return user.username === config.username; });
	if (!user) {
		throw new Error(`User ${config.username} not found.`);
	}

	if (user.uid === OWNER_UID) {
		throw new Error(`Owner cannot be deleted.`);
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

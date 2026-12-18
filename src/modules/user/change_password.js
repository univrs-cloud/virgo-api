import fs from 'fs/promises';
import * as yaml from 'js-yaml';
import bcrypt from 'bcryptjs';
import linuxSysUser from 'linux-sys-user';
import * as setupStateUtils from '../../utils/setup_state.js';
import * as ownerUtils from '../../utils/owner.js';

const linuxUser = linuxSysUser.promise();
const isSelfOrAdmin = (socket, config) => {
	return (socket.isAuthenticated && (socket.isAdmin || socket.username === config?.username));
};

const changePassword = async (job, module) => {
	const { config } = job.data;
	if (/[\r\n]/.test(String(config.password ?? ''))) {
		throw new Error('Password cannot contain line breaks.');
	}

	const user = module.toArray(module.getState('users')).find((user) => { return user.username === config.username; });
	if (!user) {
		throw new Error(`User ${config.username} not found.`);
	}

	// First-run setup acts as no account at all, so there is no owner to compare against — changing
	// the default user's password is the whole point of that step. Everywhere else the owner's
	// password stays the owner's to change.
	if (setupStateUtils.isCompleted()) {
		const authenticatedUser = module.toArray(module.getState('users')).find((user) => { return user.username === job.data.username; });
		if (!authenticatedUser) {
			throw new Error(`User ${job.data.username} not found.`);
		}

		if (authenticatedUser.uid !== user.uid && user.uid === ownerUtils.OWNER_UID) {
			throw new Error(`Only the owner can change his own password.`);
		}
	}

	await module.updateJobProgress(job, `Changing system user password for ${config.username}...`);
	await linuxUser.setPassword(config.username, config.password);
	await module.updateJobProgress(job, `Changing SMB user password for ${config.username}...`);
	await module.setSambaUserPassword(config.username, config.password);
	await module.updateJobProgress(job, `Changing Authelia user password for ${config.username}...`);
	await setAutheliaUserPassword();
	module.eventEmitter.emit('users:updated');
	return `${config.username} password changed.`;

	async function setAutheliaUserPassword() {
		let autheliaUsersConfig = null;
		try {
			const fileContents = await fs.readFile(module.autheliaUsersFile, { encoding: 'utf8', flag: 'r' });
			autheliaUsersConfig = yaml.load(fileContents);
		} catch (error) {
			// Authelia is installed onto the pool during setup, so until then there is no file to write
			// to — and no Authelia account whose password could be out of step with the system one.
			return;
		}

		if (autheliaUsersConfig?.users?.[config.username]) {
			autheliaUsersConfig.users[config.username].password = bcrypt.hashSync(config.password, module.cost);
			const updatedYaml = yaml.dump(autheliaUsersConfig, { indent: 2 });
			await fs.writeFile(module.autheliaUsersFile, updatedYaml, 'utf8');
		}
	}
};

export default {
	name: 'change_password',
	commands: {
		'user:password': { job: 'user:changePassword', authorize: isSelfOrAdmin }
	},
	jobs: {
		'user:changePassword': changePassword
	}
};

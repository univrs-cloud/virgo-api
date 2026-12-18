import fs from 'fs/promises';
import { execa } from 'execa';
import * as yaml from 'js-yaml';
import validator from 'validator';
import * as ownerUtils from '../../utils/owner.js';
import * as twoFactorUtils from '../../utils/two_factor.js';
import * as autheliaUtils from '../../utils/authelia.js';

const isSelfOrAdmin = (socket, config) => {
	return (socket.isAuthenticated && (socket.isAdmin || socket.username === config?.username));
};

const updateUser = async (job, module) => {
	const { config } = job.data;
	if (!validator.isEmail(String(config.email ?? ''))) {
		throw new Error(`'${config.email}' is not a valid email address.`);
	}

	const user = module.toArray(module.getState('users')).find((user) => { return user.username === config.username; });
	if (!user) {
		throw new Error(`User ${config.username} not found.`);
	}

	const authenticatedUser = module.toArray(module.getState('users')).find((user) => { return user.username === job.data.username; });
	if (authenticatedUser && authenticatedUser.uid !== user.uid && user.uid === ownerUtils.OWNER_UID) {
		throw new Error(`Only the owner can update his own profile.`);
	}

	const isOwner = (authenticatedUser?.uid === ownerUtils.OWNER_UID);

	await module.updateJobProgress(job, `Updating system user ${config.username}...`);
	await execa('chfn', ['-f', config.fullname, config.username]);
	await module.updateJobProgress(job, `Updating Authelia user ${config.username}...`);
	await updateAutheliaUser();
	module.eventEmitter.emit('users:updated');
	return `User ${config.username} updated.`

	async function updateAutheliaUser() {
		const fileContents = await fs.readFile(module.autheliaUsersFile, { encoding: 'utf8', flag: 'r' });
		let autheliaUsersConfig = yaml.load(fileContents);
		if (autheliaUsersConfig?.users?.[config.username]) {
			autheliaUsersConfig.users[config.username].displayname = config.fullname;
			autheliaUsersConfig.users[config.username].email = config.email;
			if (isOwner && authenticatedUser.username !== config.username) {
				const twoFactorGroups = (autheliaUsersConfig.users[config.username].groups || []).filter((group) => { return group === twoFactorUtils.TWO_FACTOR_GROUP; });
				autheliaUsersConfig.users[config.username].groups = [(config.role === 'admin' ? autheliaUtils.ADMIN_GROUP : 'users'), ...twoFactorGroups];
			}
			const updatedYaml = yaml.dump(autheliaUsersConfig, { indent: 2 });
			await fs.writeFile(module.autheliaUsersFile, updatedYaml, 'utf8');
		}
	}
};

export default {
	name: 'update',
	commands: {
		'user:update': { job: 'user:update', authorize: isSelfOrAdmin }
	},
	jobs: {
		'user:update': updateUser
	}
};

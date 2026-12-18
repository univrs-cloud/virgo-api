import fs from 'fs';
import ini from 'ini';
import { execa } from 'execa';
import * as virtualIpUtils from '../../utils/virtual_ip.js';

const toggleShare = async (job, module) => {
	const { config } = job.data;
	const { type, name } = config;
	if (!Object.hasOwn(module.shareLabels, type)) {
		throw new Error(`Share type is required and must be one of: ${Object.keys(module.shareLabels).join(', ')}.`);
	}

	const label = module.shareLabels[type];
	const shareConfigFile = (type === 'folder' ? await module.findFolderShareConfigFile(name) : module.backupDisksConf);
	if (shareConfigFile === null) {
		throw new Error(`${label} ${name} was not found.`);
	}

	let shares = {};
	try {
		shares = ini.parse(fs.readFileSync(shareConfigFile, 'utf8'));
	} catch (error) {
		throw new Error(`Cannot read config: ${error.message}`);
	}

	const share = shares[name];
	if (!share) {
		throw new Error(`${label} ${name} was not found.`);
	}

	const isEnabled = (config.isEnabled === true);
	if (isEnabled && !await virtualIpUtils.holdsVirtualIp()) {
		throw new Error('Shares are turned on only on the node holding the virtual IP.');
	}

	await module.updateJobProgress(job, `${(isEnabled ? 'Enabling' : 'Disabling')} ${label.toLowerCase()} ${name}...`);
	if (isEnabled) {
		delete share.available;
		delete share.browseable;
	} else {
		share.available = 'no';
		share.browseable = 'no';
	}
	fs.writeFileSync(shareConfigFile, ini.stringify(shares), 'utf8');
	await execa('smbcontrol', ['all', 'reload-config']);
	if (!isEnabled) {
		await execa('smbcontrol', ['smbd', 'close-share', name]);
	}
	module.eventEmitter.emit('shares:updated');
	return `${label} ${name} ${(isEnabled ? 'enabled' : 'disabled')}.`;
};

export default {
	name: 'toggle',
	commands: {
		'share:toggle': { job: 'share:toggle' }
	},
	jobs: {
		'share:toggle': toggleShare
	}
};

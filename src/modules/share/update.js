import fs from 'fs';
import ini from 'ini';
import { execa } from 'execa';
import * as poolUtils from '../../utils/pool.js';

const updateFolder = async (job, module) => {
	const { config } = job.data;
	const { name, validUsers = [], refquota: refquotaRaw } = config;
	const refquota = (Number.isInteger(refquotaRaw) ? module.refquotaToZfsString(refquotaRaw) : 'none');
	const shareConfigFile = await module.findFolderShareConfigFile(name);
	if (shareConfigFile === null) {
		throw new Error(`Folder "${name}" not found in config.`);
	}
	let shares = {};
	try {
		shares = ini.parse(fs.readFileSync(shareConfigFile, 'utf8'));
	} catch (error) {
		throw new Error(`Cannot read config: ${error.message}`);
	}
	const share = shares[name];
	if (!share?.path) {
		throw new Error(`Folder "${name}" has no path.`);
	}

	const dataset = await module.pathToZfsDataset(share.path);
	const customPath = (dataset === null ? share.path : null);

	await module.updateJobProgress(job, `Updating folder ${name}...`);
	if (dataset !== null) {
		await execa('zfs', ['set', `refquota=${refquota}`, dataset]);
	}
	share['guest ok'] = (validUsers.length === 0 ? 'yes' : 'no');
	share['valid users'] = validUsers.join(' ');
	fs.writeFileSync(shareConfigFile, ini.stringify(shares), 'utf8');
	await execa('smbcontrol', ['all', 'reload-config']);
	if (customPath !== null) {
		await module.addJob('share:projectspace:apply', {
			sharePath: customPath,
			comment: share.comment
		});
	}
	module.eventEmitter.emit('shares:updated');
	return `Folder ${name} updated.`;
};

const updateBackupDisk = async (job, module) => {
	const { config } = job.data;
	const { name, validUsers = [], refquota: refquotaRaw } = config;
	const refquota = (Number.isInteger(refquotaRaw) ? module.refquotaToZfsString(refquotaRaw) : 'none');
	let shares = {};
	try {
		shares = ini.parse(fs.readFileSync(module.backupDisksConf, 'utf8'));
	} catch (error) {
		throw new Error(`Cannot read config: ${error.message}`);
	}

	const share = shares[name];
	if (!share) {
		throw new Error(`Backup disk "${name}" not found in config.`);
	}

	if (!share.path) {
		throw new Error(`Backup disk "${name}" has no path.`);
	}

	const path = (share.path.startsWith(`${poolUtils.BACKUP_DISKS_DIR}/`) ? share.path : null);
	const dataset = await module.pathToZfsDataset(path);
	if (dataset === null) {
		throw new Error(`No dataset found for mountpoint "${share.path}".`);
	}

	await module.updateJobProgress(job, `Updating backup disk ${name}...`);
	await execa('zfs', ['set', `refquota=${refquota}`, dataset]);
	share['valid users'] = validUsers.join(' ');
	fs.writeFileSync(module.backupDisksConf, ini.stringify(shares), 'utf8');
	await execa('smbcontrol', ['all', 'reload-config']);
	module.eventEmitter.emit('shares:updated');
	return `Backup disk ${name} updated.`;
};

const updateShare = async (job, module) => {
	const { config } = job.data;
	const { type } = config;
	const validTypes = ['folder', 'backupDisk'];
	if (!type || !validTypes.includes(type)) {
		throw new Error(`Share type is required and must be one of: ${validTypes.join(', ')}.`);
	}

	if (type === 'folder') {
		return updateFolder(job, module);
	}

	if (type === 'backupDisk') {
		return updateBackupDisk(job, module);
	}

	throw new Error(`Share type "${type}" is not yet implemented.`);
};

export default {
	name: 'update',
	commands: {
		'share:update': { job: 'share:update' }
	},
	jobs: {
		'share:update': updateShare
	}
};

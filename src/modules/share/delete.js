import fs from 'fs';
import ini from 'ini';
import { execa } from 'execa';
import * as sanoidUtils from '../../utils/sanoid.js';
import * as poolUtils from '../../utils/pool.js';
import { createLog } from '../../utils/log.js';

const log = createLog('share:delete');

const deleteFolder = async (job, module) => {
	const { config } = job.data;
	const { name } = config;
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
		throw new Error(`Folder "${share?.comment || name}" has no path.`);
	}

	const dataset = await module.pathToZfsDataset(share.path);
	const customPath = (dataset === null ? share.path : null);
	const isVirgoManagedDataset = (dataset !== null && dataset.startsWith(`${module.foldersDataset}/`));

	await module.updateJobProgress(job, `Deleting folder ${share.comment}...`);
	if (isVirgoManagedDataset) {
		await execa('zfs', ['destroy', '-r', dataset]);
		try {
			await sanoidUtils.removeSection(dataset);
		} catch (error) {
			log.error(`Could not remove the ${dataset} snapshots configuration: ${error.message}`);
		}
	}
	delete shares[name];
	fs.writeFileSync(shareConfigFile, ini.stringify(shares), 'utf8');
	await execa('smbcontrol', ['all', 'reload-config']);
	if (customPath !== null) {
		await module.addJob('share:projectspace:remove', {
			sharePath: customPath,
			comment: share.comment
		});
	}
	module.eventEmitter.emit('shares:updated');
	return `Folder ${share.comment} deleted.`;
};

const deleteBackupDisk = async (job, module) => {
	const { config } = job.data;
	const { name } = config;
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
		throw new Error(`Backup disk "${share.comment}" has no path.`);
	}

	const path = (share.path.startsWith(`${poolUtils.BACKUP_DISKS_DIR}/`) ? share.path : null);
	const dataset = await module.pathToZfsDataset(path);
	if (dataset === null) {
		throw new Error(`Cannot derive dataset from path "${share.path}".`);
	}

	await module.updateJobProgress(job, `Deleting backup disk ${share.comment}...`);
	await execa('zfs', ['destroy', '-r', dataset]);
	try {
		await sanoidUtils.removeSection(dataset);
	} catch (error) {
		log.error(`Could not remove the ${dataset} snapshots configuration: ${error.message}`);
	}
	delete shares[name];
	fs.writeFileSync(module.backupDisksConf, ini.stringify(shares), 'utf8');
	await execa('smbcontrol', ['all', 'reload-config']);
	module.eventEmitter.emit('shares:updated');
	return `Backup disk ${share.comment} deleted.`;
};

const deleteShare = async (job, module) => {
	const { config } = job.data;
	const { type } = config;
	const validTypes = ['folder', 'backupDisk'];
	if (!type || !validTypes.includes(type)) {
		throw new Error(`Share type is required and must be one of: ${validTypes.join(', ')}.`);
	}

	if (type === 'folder') {
		return deleteFolder(job, module);
	}

	if (type === 'backupDisk') {
		return deleteBackupDisk(job, module);
	}

	throw new Error(`Share type "${type}" is not yet implemented.`);
};

export default {
	name: 'delete',
	commands: {
		'share:delete': { job: 'share:delete' }
	},
	jobs: {
		'share:delete': deleteShare
	}
};

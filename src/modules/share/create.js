import fs from 'fs';
import path from 'path';
import ini from 'ini';
import { execa } from 'execa';
import * as sanoidUtils from '../../utils/sanoid.js';
import * as poolUtils from '../../utils/pool.js';
import * as nextcloudUtils from '../../utils/nextcloud.js';
import * as ownerUtils from '../../utils/owner.js';

const slug = (comment) => {
	return (comment || '').toLowerCase().trim().replace(/\s+/g, '_');
};

const createFolder = async (job, module) => {
	const { config } = job.data;
	const { comment, validUsers = [], refquota: refquotaRaw, path: customPath, snapshots, snapshotRule } = config;
	await module.updateJobProgress(job, `Creating folder ${comment}...`);

	let sharePath;
	let snapshotsError = null;
	if (customPath) {
		if (!fs.existsSync(customPath)) {
			throw new Error(`Path "${customPath}" does not exist.`);
		}
		sharePath = customPath;
	} else {
		const dataset = `${module.foldersDataset}/${slug(comment)}`;
		const refquota = (Number.isInteger(refquotaRaw) ? module.refquotaToZfsString(refquotaRaw) : 'none');
		const { exitCode: datasetExists } = await execa('zfs', ['list', '-j', '-o', 'name', dataset], { reject: false });
		if (datasetExists !== 0) {
			await execa('zfs', ['create', '-o', `refquota=${refquota}`, dataset]);
		}
		sharePath = `${poolUtils.FOLDERS_DIR}/${slug(comment)}`;
		if (snapshots === false) {
			try {
				await sanoidUtils.setMode(dataset, 'disabled');
			} catch (error) {
				snapshotsError = `its snapshots could not be disabled: ${error.message}`;
			}
		} else if (snapshotRule) {
			try {
				await sanoidUtils.setRule(dataset, snapshotRule);
			} catch (error) {
				snapshotsError = `its snapshot rule could not be set: ${error.message}`;
			}
		}
	}

	let shares = {};
	try {
		const existingConf = fs.readFileSync(module.foldersConf, 'utf8');
		shares = ini.parse(existingConf);
	} catch {
		// missing or unreadable: treat as empty and write new file
	}
	if (customPath) {
		const existingKey = Object.keys(shares).find((key) => { return shares[key].path === customPath; });
		if (existingKey && existingKey !== slug(comment)) {
			delete shares[existingKey];
		}
	}
	const nextcloudPath = isNextcloudCustomPath(customPath);
	shares[`${slug(comment)}`] = {
		path: sharePath,
		comment,
		'browseable': 'yes',
		'writable': 'yes',
		'read only': 'no',
		'guest ok': (validUsers.length === 0 ? 'yes' : 'no'),
		'create mask': '0775',
		'directory mask': '0755',
		'force user': (nextcloudPath ? ownerUtils.OWNER_USERNAME : 'root'),
		...(nextcloudPath ? { 'force group': ownerUtils.OWNER_GROUP } : {}),
		'valid users': validUsers.join(' ')
	};
	const dir = path.dirname(module.foldersConf);
	if (!fs.existsSync(dir)) {
		fs.mkdirSync(dir, { recursive: true });
	}
	fs.writeFileSync(module.foldersConf, ini.stringify(shares), 'utf8');
	await execa('smbcontrol', ['all', 'reload-config']);
	if (customPath) {
		await module.addJob('share:projectspace:apply', { sharePath, comment });
	}
	module.eventEmitter.emit('shares:updated');
	if (snapshotsError) {
		throw new Error(`Folder ${comment} created, but ${snapshotsError}`);
	}

	return `Folder ${comment} created.`;

	function isNextcloudCustomPath(pathToCheck) {
		return typeof pathToCheck === 'string' && pathToCheck.startsWith(`${nextcloudUtils.NEXTCLOUD_DATA_DIR}/`);
	}
};

const createBackupDisk = async (job, module) => {
	const { config } = job.data;
	const { comment, validUsers = [], refquota: refquotaRaw } = config;
	const dataset = `${module.backupDisksDataset}/${slug(comment)}`;
	const refquota = (Number.isInteger(refquotaRaw) ? module.refquotaToZfsString(refquotaRaw) : 'none');
	await module.updateJobProgress(job, `Creating backup disk ${comment}...`);
	const { exitCode: datasetExists } = await execa('zfs', ['list', '-j', '-o', 'name', dataset], { reject: false });
	if (datasetExists !== 0) {
		await execa('zfs', ['create', '-o', `refquota=${refquota}`, dataset]);
	}
	let shares = {};
	try {
		const existingConf = fs.readFileSync(module.backupDisksConf, 'utf8');
		shares = ini.parse(existingConf);
	} catch {
		// missing or unreadable: treat as empty and write new file
	}
	shares[`backup_disk_${slug(comment)}`] = {
		path: `/time_capsule/${slug(comment)}`,
		comment,
		'browseable': 'yes',
		'writable': 'yes',
		'read only': 'no',
		'guest ok': 'no',
		'create mask': '0775',
		'directory mask': '0755',
		'force user': 'root',
		'valid users': validUsers.join(' '),
		'veto files': '',
		'delete veto files': 'no',
		'vfs objects': 'catia fruit streams_xattr acl_xattr',
		'fruit:time machine': 'yes',
		'fruit:metadata': 'stream',
		'fruit:posix_rename': 'yes',
		'fruit:nfs_aces': 'no',
		'fruit:veto_appledouble': 'no',
		'fruit:delete_empty_adfiles': 'yes',
		'fruit:wipe_intentionally_left_blank_rfork': 'yes'
	};
	const dir = path.dirname(module.backupDisksConf);
	if (!fs.existsSync(dir)) {
		fs.mkdirSync(dir, { recursive: true });
	}
	fs.writeFileSync(module.backupDisksConf, ini.stringify(shares), 'utf8');
	await execa('smbcontrol', ['all', 'reload-config']);
	module.eventEmitter.emit('shares:updated');
	return `Backup disk ${comment} created.`;
};

const createShare = async (job, module) => {
	const { config } = job.data;
	const { type } = config;
	const validTypes = ['folder', 'backupDisk'];
	if (!type || !validTypes.includes(type)) {
		throw new Error(`Share type is required and must be one of: ${validTypes.join(', ')}.`);
	}

	if (type === 'folder') {
		return createFolder(job, module);
	}

	if (type === 'backupDisk') {
		return createBackupDisk(job, module);
	}

	throw new Error(`Share type "${type}" is not yet implemented.`);
};

export default {
	name: 'create',
	commands: {
		'share:create': { job: 'share:create' }
	},
	jobs: {
		'share:create': createShare
	}
};

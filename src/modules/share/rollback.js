import fs from 'fs';
import { execa } from 'execa';
import ini from 'ini';

const LABELS = {
	folder: 'Folder',
	backupDisk: 'Backup disk'
};

const rollbackShare = async (job, module) => {
	const { config } = job.data;
	const { type, name } = config;
	if (!Object.hasOwn(LABELS, type)) {
		throw new Error(`Share type is required and must be one of: ${Object.keys(LABELS).join(', ')}.`);
	}

	const label = LABELS[type];
	const shareConfigFile = (type === 'folder' ? await module.findFolderShareConfigFile(name) : module.backupDisksConf);
	if (shareConfigFile === null) {
		throw new Error(`${label} "${name}" not found in config.`);
	}

	let shares = {};
	try {
		shares = ini.parse(fs.readFileSync(shareConfigFile, 'utf8'));
	} catch (error) {
		throw new Error(`Cannot read config: ${error.message}`);
	}
	const share = shares[name];
	if (!share?.path) {
		throw new Error(`${label} "${share?.comment || name}" has no path.`);
	}

	const snapshotName = String(config?.snapshot ?? '');
	if (snapshotName === '') {
		throw new Error(`No snapshot was given to roll ${label.toLowerCase()} ${share.comment} back to.`);
	}

	const dataset = await module.pathToZfsDataset(share.path);
	if (!(type === 'folder' ? module.isFolderDataset(dataset) : module.isBackupDiskDataset(dataset))) {
		throw new Error(`${label} ${share.comment} cannot be rolled back.`);
	}

	const snapshot = `${dataset}@${snapshotName}`;
	const { exitCode: snapshotExists } = await execa('zfs', ['list', '-j', '-o', 'name', '-t', 'snapshot', snapshot], { reject: false });
	if (snapshotExists !== 0) {
		throw new Error(`${label} ${share.comment} snapshot not found.`);
	}

	await module.updateJobProgress(job, `Rolling back ${label.toLowerCase()} ${share.comment}...`);
	try {
		await execa('zfs', ['rollback', '-r', snapshot]);
	} catch (error) {
		throw new Error(`Could not roll back ${label.toLowerCase()} ${share.comment}.`);
	}

	return `${label} ${share.comment} rolled back.`;
};

export default {
	name: 'rollback',
	commands: {
		'share:rollback': { job: 'share:rollback' }
	},
	jobs: {
		'share:rollback': async (job, module) => {
			try {
				return await rollbackShare(job, module);
			} finally {
				module.eventEmitter.emit('host:storage:snapshots:fetch');
				module.eventEmitter.emit('shares:updated');
			}
		}
	}
};

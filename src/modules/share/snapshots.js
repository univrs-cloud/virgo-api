import fs from 'fs';
import ini from 'ini';
import * as sanoid from '../../utils/sanoid.js';

const LABELS = {
	folder: 'Folder',
	backupDisk: 'Backup disk'
};

const updateSnapshots = async (job, module) => {
	const { config } = job.data;
	const { type, name, rule } = config;
	if (!Object.hasOwn(LABELS, type)) {
		throw new Error(`Share type is required and must be one of: ${Object.keys(LABELS).join(', ')}.`);
	}

	const mode = String(config?.mode ?? '').toLowerCase();
	if ((mode || !rule) && !sanoid.MODES.includes(mode)) {
		throw new Error(`Snapshots mode must be one of: ${sanoid.MODES.join(', ')}.`);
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

	const dataset = await module.pathToZfsDataset(share.path);
	if (!(type === 'folder' ? module.isFolderDataset(dataset) : module.isBackupDiskDataset(dataset))) {
		throw new Error(`Snapshots of ${label.toLowerCase()} "${share.comment}" cannot be changed.`);
	}

	await module.updateJobProgress(job, `Updating ${label.toLowerCase()} ${share.comment} snapshots...`);
	if (mode) {
		await sanoid.setMode(dataset, mode);
	}
	if (rule) {
		await sanoid.setRule(dataset, rule);
	}
	module.eventEmitter.emit('shares:updated');
	if (rule) {
		return `${label} ${share.comment} snapshots ${(mode ? `${mode}, ` : '')}following the rule ${rule}.`;
	}

	return `${label} ${share.comment} snapshots ${mode}.`;
};

export default {
	name: 'snapshots',
	commands: {
		'share:snapshots:update': { job: 'share:snapshots:update' }
	},
	jobs: {
		'share:snapshots:update': updateSnapshots
	}
};

import path from 'path';
import { fileURLToPath } from 'url';
import { execa } from 'execa';
import * as sanoidUtils from '../utils/sanoid.js';
import { createLog } from '../utils/log.js';

const log = createLog('migrations');

const isMainModule = path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1]);

const PARENT_DATASETS = ['messier/apps', 'messier/folders'];
const BACKUP_DISKS_DATASET = 'messier/time_capsule';

const destroyParentSnapshots = async (dataset) => {
	const { exitCode, stdout, stderr } = await execa('zfs', ['list', '-H', '-t', 'snapshot', '-d', '1', '-o', 'name', dataset], { reject: false });
	if (exitCode !== 0) {
		log.error(`Could not list the snapshots of ${dataset}:`, stderr);
		return;
	}

	const names = stdout.split('\n').filter((name) => { return name.startsWith(`${dataset}@autosnap_`); }).map((name) => { return name.slice(dataset.length + 1); });
	if (names.length === 0) {
		return;
	}

	const destroy = await execa('zfs', ['destroy', `${dataset}@${names.join(',')}`], { reject: false });
	if (destroy.exitCode !== 0) {
		log.error(`Could not delete the snapshots of ${dataset}:`, destroy.stderr);
		return;
	}

	log.info(`Deleted ${names.length} snapshots of ${dataset}.`);
};

const snapshotOnlyChildren = async () => {
	try {
		for (const dataset of PARENT_DATASETS) {
			await sanoidUtils.setValues(dataset, { process_children_only: 'yes' });
		}
		await sanoidUtils.addSection(BACKUP_DISKS_DATASET, { use_template: 'production', recursive: 'yes', process_children_only: 'yes' });

		for (const dataset of PARENT_DATASETS) {
			await destroyParentSnapshots(dataset);
		}
	} catch (error) {
		log.error(`Snapshotting only the children failed:`, error);
	}
};

if (isMainModule) {
	snapshotOnlyChildren();
}

export default snapshotOnlyChildren;

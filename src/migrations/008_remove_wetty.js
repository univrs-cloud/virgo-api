import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import { execa } from 'execa';
import { createLog } from '../utils/log.js';

const log = createLog('migrations');

const isMainModule = path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1]);

const APP_NAME = 'wetty';
const APP_DATASET = `messier/apps/${APP_NAME}`;
const COMPOSE_DIR = `/messier/apps/${APP_NAME}/.docker`;

const exists = async (target) => {
	try {
		await fs.access(target);
		return true;
	} catch (error) {
		return false;
	}
};

const removeWetty = async () => {
	try {
		const { default: DataService } = await import('../database/data_service.js');
		if (!await DataService.getApplication(APP_NAME)) {
			log.info(`Wetty is not installed. Skipping its removal.`);
			return;
		}

		if (await exists(COMPOSE_DIR)) {
			await execa('docker', ['compose', '-p', APP_NAME, 'down', '-v'], { cwd: COMPOSE_DIR });
		}
		await DataService.deleteApplication(APP_NAME);

		const prune = await execa('docker', ['image', 'prune', '--all', '--force'], { reject: false });
		if (prune.exitCode !== 0) {
			log.error(`Could not remove the unused images:`, prune.stderr);
		}

		const { exitCode, stderr } = await execa('zfs', ['destroy', '-r', APP_DATASET], { reject: false });
		if (exitCode !== 0) {
			log.error(`Could not remove the ${APP_DATASET} dataset:`, stderr);
			return;
		}

		const sanoid = await import('../utils/sanoid.js');
		await sanoid.removeSection(APP_DATASET);
		log.info(`Removed wetty and its dataset.`);
	} catch (error) {
		log.error(`Removing wetty failed:`, error);
	}
};

if (isMainModule) {
	removeWetty();
}

export default removeWetty;

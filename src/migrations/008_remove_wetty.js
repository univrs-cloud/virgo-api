import path from 'path';
import { fileURLToPath } from 'url';
import { execa } from 'execa';
import { Queue, QueueEvents } from 'bullmq';
import { createLog } from '../utils/log.js';

const log = createLog('migrations');

const isMainModule = path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1]);

const APP_NAME = 'wetty';
const APP_DATASET = `messier/apps/${APP_NAME}`;
const UNINSTALL_TIMEOUT = 10 * 60 * 1000;

const removeDataset = async () => {
	const { exitCode, stderr } = await execa('zfs', ['destroy', '-r', APP_DATASET], { reject: false });
	if (exitCode !== 0) {
		log.error(`Could not remove the ${APP_DATASET} dataset:`, stderr);
		return;
	}

	const sanoid = await import('../utils/sanoid.js');
	await sanoid.removeSection(APP_DATASET);
	log.info(`Removed the ${APP_DATASET} dataset.`);
};

const removeWetty = async () => {
	try {
		const { default: DataService } = await import('../database/data_service.js');
		if (!await DataService.getApplication(APP_NAME)) {
			log.info(`Wetty is not installed. Skipping its removal.`);
			return;
		}

		const { default: config } = await import('../../config.js');
		const { getQueueName } = await import('../queues.js');
		const connection = { host: config.redis.host, port: config.redis.port };
		const queue = new Queue(getQueueName('docker'), { connection });
		const queueEvents = new QueueEvents(getQueueName('docker'), { connection });
		try {
			await queueEvents.waitUntilReady();
			const job = await queue.add('app:performAction', { config: { name: APP_NAME, action: 'uninstall' }, username: 'system' });
			await job.waitUntilFinished(queueEvents, UNINSTALL_TIMEOUT);
		} finally {
			await queueEvents.close();
			await queue.close();
		}

		if (await DataService.getApplication(APP_NAME)) {
			log.info(`Wetty is still installed. Keeping its dataset.`);
			return;
		}

		await removeDataset();
	} catch (error) {
		log.error(`Removing wetty failed:`, error);
	}
};

if (isMainModule) {
	removeWetty();
}

export default removeWetty;

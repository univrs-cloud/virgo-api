import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { Queue } from 'bullmq';
import config from '../config.js';
import { createLog } from './utils/log.js';

const log = createLog('queues');

const MODULES = fs.readdirSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'modules'), { withFileTypes: true })
	.filter((entry) => { return entry.isDirectory() && fs.existsSync(path.join(entry.parentPath, entry.name, 'index.js')); })
	.map((entry) => { return entry.name; });

const getQueueName = (moduleName) => `${moduleName}-jobs`;

/** Cron / repeatable jobs only (`addJobSchedule`). Regular `addJob` stays on `getQueueName`. */
const getScheduledQueueName = (moduleName) => `${moduleName}-scheduled-jobs`;

const PARALLEL_CONCURRENCY = {
	docker: 4,
	host: 4
};

const getParallelQueueName = (moduleName) => `${moduleName}-parallel-jobs`;

const getParallelConcurrency = (moduleName) => PARALLEL_CONCURRENCY[moduleName] ?? 0;

const SNAPSHOTS_QUEUE_MODULES = ['host'];

const getSnapshotsQueueName = (moduleName) => `${moduleName}-snapshots-jobs`;

const hasSnapshotsQueue = (moduleName) => SNAPSHOTS_QUEUE_MODULES.includes(moduleName);

const QUEUE_NAMES = MODULES.flatMap((module) => [
	getQueueName(module),
	getScheduledQueueName(module),
	...(getParallelConcurrency(module) > 0 ? [getParallelQueueName(module)] : []),
	...(hasSnapshotsQueue(module) ? [getSnapshotsQueueName(module)] : [])
]);

let hasCleanedUp = false;

async function cleanupQueues() {
	if (hasCleanedUp) {
		return;
	}
	
	hasCleanedUp = true;

	const connection = {
		host: config.redis.host,
		port: config.redis.port
	};

	log.info('Cleaning up stale BullMQ jobs...');

	for (const name of QUEUE_NAMES) {
		try {
			const queue = new Queue(name, { connection });
			await queue.obliterate({ force: true });
			await queue.close();
		} catch (error) {
			// Queue may not exist yet, that's fine
		}
	}

	log.info('Queue cleanup complete.');
}

export {
	QUEUE_NAMES,
	getQueueName,
	getScheduledQueueName,
	getParallelQueueName,
	getParallelConcurrency,
	getSnapshotsQueueName,
	hasSnapshotsQueue,
	cleanupQueues
};

import { randomUUID } from 'crypto';
import { execaSync } from 'execa';
import { Queue } from 'bullmq';
import camelcaseKeys from 'camelcase-keys';
import config from '../config.js';
import docker from '../src/utils/docker_client.js';
import { getSnapshotsQueueName } from '../src/queues.js';
import * as poolUtils from '../src/utils/pool.js';

const isChildOf = (dataset, parent) => {
	const prefix = `${parent}/`;
	return dataset.toLowerCase().startsWith(prefix) && !dataset.slice(prefix.length).includes('/');
};

const recordDigests = async (datasets, snapshotNames) => {
	const appDatasets = datasets.filter((dataset) => { return isChildOf(dataset, poolUtils.APPS_DATASET); });
	if (!appDatasets.length) {
		return;
	}

	try {
		const images = camelcaseKeys(await docker.listImages({ all: true, digests: true }), { deep: true });
		for (const dataset of appDatasets) {
			const name = dataset.slice(poolUtils.APPS_DATASET.length + 1).toLowerCase();
			const containers = camelcaseKeys(await docker.listContainers({ all: true, filters: { label: [`com.docker.compose.project=${name}`] } }), { deep: true });
			const serviceImageDigests = {};
			for (const container of containers) {
				const image = images.find((image) => { return image.id === container.imageId; });
				const digest = image?.repoDigests?.[0]?.split('@')[1];
				if (digest) {
					serviceImageDigests[container.labels?.comDockerComposeService] = { image: container.image, digest };
				}
			}
			if (!Object.keys(serviceImageDigests).length) {
				continue;
			}

			execaSync('zfs', ['set', `${poolUtils.IMAGES_PROPERTY}=${JSON.stringify(serviceImageDigests)}`, ...snapshotNames.map((snapshotName) => { return `${dataset}@${snapshotName}`; })]);
		}
	} catch (error) {
		console.error('Could not record the snapshot images:', error.message || error);
		process.exitCode = 1;
	}
};

const queueReplicationCheck = async (datasets) => {
	const isReplicated = datasets.some((dataset) => {
		return poolUtils.REPLICATED_PARENTS.some((parent) => { return isChildOf(dataset, parent); });
	});
	if (!isReplicated) {
		return;
	}

	const connection = {
		host: config.redis.host,
		port: config.redis.port
	};
	const queue = new Queue(getSnapshotsQueueName('host'), {
		connection,
		defaultJobOptions: {
			removeOnComplete: 100,
			removeOnFail: 100
		}
	});
	try {
		await queue.add('host:replications:check', {}, { jobId: randomUUID() });
	} catch (error) {
		console.error('Could not start replicating the new snapshots:', error.message || error);
		process.exitCode = 1;
	} finally {
		await queue.close();
	}
};

const snapshotsTaken = async (options) => {
	const datasets = String(options.dataset ?? '').split(',').map((dataset) => { return dataset.trim(); }).filter(Boolean);
	const snapshotNames = String(options.snapshots ?? '').split(',').map((snapshotName) => { return snapshotName.trim(); }).filter(Boolean);
	if (!datasets.length || !snapshotNames.length) {
		console.error('A dataset and at least one snapshot name are required.');
		process.exitCode = 1;
		return;
	}

	await recordDigests(datasets, snapshotNames);
	await queueReplicationCheck(datasets);
};

const register = (program) => {
	const snapshotsCmd = program
		.command('snapshots')
		.description('ZFS snapshots');

	snapshotsCmd
		.command('taken')
		.description('Record the image digests an app runs on its snapshots and start replicating them. Sanoid runs this after every snapshot')
		.option('--dataset <names>', 'Comma-separated datasets the snapshots were taken of', process.env.SANOID_TARGETS)
		.option('--snapshots <names>', 'Comma-separated snapshot names, without the dataset', process.env.SANOID_SNAPNAMES)
		.action(snapshotsTaken);
};

export default register;

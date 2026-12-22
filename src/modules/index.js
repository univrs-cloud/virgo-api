import * as queues from '../queues.js';
import createRuntimeModule from './runtime/index.js';
import createJobModule from './job/index.js';
import createConfigurationModule from './configuration/index.js';
import createHostModule from './host/index.js';
import createUserModule from './user/index.js';
import createDockerModule from './docker/index.js';
import createShortcutModule from './shortcut/index.js';
import createShareModule from './share/index.js';
import createIndexerModule from './indexer/index.js';
import createWeatherModule from './weather/index.js';

export default async () => {
	await queues.cleanupQueues();

	const modules = [
		createRuntimeModule(),
		createJobModule(),
		createConfigurationModule(),
		createHostModule(),
		createUserModule(),
		createDockerModule(),
		createShortcutModule(),
		createShareModule(),
		createIndexerModule(),
		createWeatherModule()
	];

	return {
		modules
	};
};

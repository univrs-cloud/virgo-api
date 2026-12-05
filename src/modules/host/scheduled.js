import { execa } from 'execa';

const register = (module) => {
	module.generateUpdates();
	
	// Schedule updates checker to run daily at midnight
	module.addJobSchedule(
		'host:updates:check',
		{ pattern: '0 0 0 * * *' }
	);

	module.addJobSchedule(
		'host:apt:autoclean',
		{ pattern: '0 0 3 * * *' }
	);

	module.addJobSchedule(
		'host:storage:refresh',
		{ pattern: '0 */5 * * * *' }
	);

	module.addJobSchedule(
		'host:storage:snapshots:refresh',
		{ pattern: '0 1/15 * * * *' }
	);
};

export default {
	name: 'scheduled',
	register,
	jobs: {
		'host:updates:check': async (job, module) => {
			module.generateUpdates();
			return ``;
		},
		'host:apt:autoclean': async (job, module) => {
			if (await module.isUpdateInProgress()) {
				return ``;
			}

			await execa('apt', ['autoclean']);
			return ``;
		},
		'host:storage:refresh': async (job, module) => {
			if (module.getPoller('storage')?.isRunning) {
				return ``;
			}

			await module.getPlugin('polling')?.refreshStorage(module);
			return ``;
		},
		'host:storage:snapshots:refresh': async (job, module) => {
			module.eventEmitter.emit('host:storage:snapshots:fetch');
			return ``;
		}
	}
};

import BaseModule from '../base.js';
import * as queues from '../../queues.js';

// Exclude job-jobs (self) and weather-jobs from monitoring
const EXCLUDED_FROM_MONITORING = ['job-jobs', 'weather-jobs', 'runtime-jobs'];

class JobModule extends BaseModule {
	#queues = queues.QUEUE_NAMES.filter((name) => {
		if (name.endsWith('-scheduled-jobs') || name.endsWith('-snapshots-jobs')) {
			return false;
		}
		
		return !EXCLUDED_FROM_MONITORING.includes(name);
	});

	constructor() {
		super('job');
	}

	get queues() {
		return this.#queues;
	}
}

export default () => {
	return new JobModule();
};

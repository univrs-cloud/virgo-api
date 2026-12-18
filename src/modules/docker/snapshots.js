import DataService from '../../database/data_service.js';
import { isCoreApp } from '../../utils/core_apps.js';
import * as sanoid from '../../utils/sanoid.js';
import { createLog } from '../../utils/log.js';

const log = createLog('docker:snapshots');

const updateSnapshots = async (job, module) => {
	const { config } = job.data;
	const rule = config?.rule;
	const mode = String(config?.mode ?? '').toLowerCase();
	if ((mode || !rule) && !sanoid.MODES.includes(mode)) {
		throw new Error(`Snapshots mode must be one of: ${sanoid.MODES.join(', ')}.`);
	}

	const app = await DataService.getApplication(config?.name);
	if (!app) {
		throw new Error(`App not found.`);
	}

	if (isCoreApp(app.name)) {
		throw new Error(`Snapshots of ${app.title} cannot be changed.`);
	}

	await module.updateJobProgress(job, `Updating ${app.title} snapshots...`);
	if (mode) {
		await sanoid.setMode(`${module.appsDataset}/${app.name}`, mode);
	}
	if (rule) {
		await sanoid.setRule(`${module.appsDataset}/${app.name}`, rule);
	}
	module.eventEmitter.emit('configured:updated');
	if (rule) {
		return `${app.title} snapshots ${(mode ? `${mode}, ` : '')}following the rule ${rule}.`;
	}

	return `${app.title} snapshots ${mode}.`;
};

const register = (module) => {
	const hook = { post_snapshot_script: 'virgo snapshots taken', script_timeout: '30' };
	sanoid.addSection('template_default', hook)
		.then(() => { return sanoid.setValues('template_default', hook); })
		.then(() => { return sanoid.removeValues(module.appsDataset, Object.keys(hook)); })
		.catch((error) => { log.error(`Could not set the snapshot script: ${error.message}`); });
};

export default {
	name: 'snapshots',
	register,
	commands: {
		'app:snapshots:update': { job: 'app:snapshots:update' }
	},
	jobs: {
		'app:snapshots:update': (job, module) => {
			return module.withAppLock(job.data?.config?.name, () => { return updateSnapshots(job, module); });
		}
	}
};

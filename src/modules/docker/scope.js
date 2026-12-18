import { execa } from 'execa';
import DataService from '../../database/data_service.js';
import * as poolUtils from '../../utils/pool.js';
import { createLog } from '../../utils/log.js';

const log = createLog('docker:scope');

let marking = Promise.resolve();

const readMark = async (dataset) => {
	const { exitCode, stdout } = await execa('zfs', ['get', '-H', '-o', 'value,source', poolUtils.SCOPE_PROPERTY, dataset], { reject: false });
	if (exitCode !== 0) {
		return null;
	}

	const [value, source] = stdout.trim().split('\t');
	return { isMarked: (String(value).toLowerCase() === poolUtils.NODE_SCOPE && String(source).toLowerCase() === 'local') };
};

const markNodeApps = async (module) => {
	const templates = await module.getTemplates();
	if (!templates.length) {
		return;
	}

	for (const application of await DataService.getApplications()) {
		const template = module.findTemplateByAppName(templates, application.name);
		if (!template) {
			continue;
		}

		const dataset = `${module.appsDataset}/${application.name}`;
		const mark = await readMark(dataset);
		if (!mark) {
			continue;
		}

		const isNodeScoped = (String(template.scope ?? '').toLowerCase() === poolUtils.NODE_SCOPE);
		if (isNodeScoped && !mark.isMarked) {
			await execa('zfs', ['set', `${poolUtils.SCOPE_PROPERTY}=${poolUtils.NODE_SCOPE}`, dataset]);
			log.info(`Marked ${dataset} as running only on this node.`);
		} else if (!isNodeScoped && mark.isMarked) {
			await execa('zfs', ['inherit', poolUtils.SCOPE_PROPERTY, dataset]);
			log.info(`Removed the node-only mark from ${dataset}.`);
		}
	}
};

const queueMarking = (module) => {
	marking = marking.then(() => { return markNodeApps(module); }).catch((error) => {
		log.error('Could not mark the apps that run only on this node:', error);
	});
	return marking;
};

const register = (module) => {
	queueMarking(module);
	module.eventEmitter.on('configured:updated', () => {
		queueMarking(module);
	});
};

export default {
	name: 'scope',
	register
};

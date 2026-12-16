import path from 'path';
import { promises as fs } from 'fs';
import { execa } from 'execa';
import camelcaseKeys from 'camelcase-keys';
import dockerCompose from 'docker-compose';
import docker from '../../utils/docker_client.js';
import dockerPullProgressParser from '../../utils/docker_pull_progress_parser.js';
import DataService from '../../database/data_service.js';
import * as sanoid from '../../utils/sanoid.js';
import { holdsVirtualIp } from '../../utils/virtual_ip.js';
import { SCOPE_PROPERTY, NODE_SCOPE } from '../../utils/pool.js';
import { createLog } from '../../utils/log.js';
import { formatPortConflicts, getPortConflicts } from '../../utils/port_conflicts.js';

const log = createLog('docker:perform_action');

const allowedAppActions = ['start', 'stop', 'kill', 'restart', 'recreate', 'uninstall'];
const allowedServiceActions = ['start', 'stop', 'kill', 'restart', 'pause', 'unpause', 'remove'];
const allowedUnmanagedActions = ['start', 'stop', 'kill', 'restart'];

const getAppPorts = async (module, name, serviceName) => {
	const custom = await module.readCustomApp(name);
	if (custom) {
		const services = (serviceName ? custom.services.filter((service) => { return service.name === serviceName; }) : custom.services);
		return services.flatMap((service) => { return service.ports; });
	}

	const template = module.findTemplateByAppName(module.toArray(module.getState('templates')), name);
	return template?.ports || [];
};

const ensurePortsAvailable = async (module, name, action, serviceName) => {
	const requiredPorts = await getAppPorts(module, name, serviceName);
	if (requiredPorts.length === 0) {
		return;
	}

	const containers = camelcaseKeys(await docker.listContainers({ all: true }), { deep: true });
	const conflicts = getPortConflicts(requiredPorts, containers, module.toArray(module.getState('configured')), name);
	if (conflicts.length > 0) {
		throw new Error(formatPortConflicts(conflicts, action));
	}
};

/** Recreating is how a broken or outdated app is put back together, so it is built from the template
 * again rather than from whatever is on disk. The project's `.env` is left alone: that is the
 * configuration this node was given, not something the catalogue decides. A template that cannot be
 * reached leaves the existing file in place — recreating from it still fixes a container, and losing
 * that on a node with no internet would be worse than being a version behind. */
const downloadComposeFile = async (job, module, template, name, composeProjectDir) => {
	await module.updateJobProgress(job, `Downloading ${template.title} project template...`);
	try {
		const response = await fetch(`${template.repository.url}${template.repository.stackfile}`);
		if (!response.ok) {
			throw new Error(`${response.status} ${response.statusText}`);
		}

		await fs.writeFile(path.join(composeProjectDir, 'docker-compose.yml'), await response.text(), 'utf-8');
		return true;
	} catch (error) {
		log.error(`Could not download the ${name} project template: ${error.message}`);
		await module.updateJobProgress(job, `Could not download the latest ${template.title} setup, recreating with the previous one...`);
		return false;
	}
};

const isNodeApp = async (module, name) => {
	const dataset = `${module.appsDataset}/${name}`;
	const { exitCode, stdout: zfsGet } = await execa('zfs', ['get', '-j', SCOPE_PROPERTY, dataset], { reject: false });
	return (exitCode === 0 && JSON.parse(zfsGet || '{}')?.datasets?.[dataset]?.properties?.[SCOPE_PROPERTY]?.value?.toLowerCase() === NODE_SCOPE);
};

const performAppAction = async (job, module) => {
	const { config } = job.data;
	if (!allowedAppActions.includes(config?.action)) {
		throw new Error(`Not allowed to perform ${config?.action} on apps.`);
	}

	const existingApp = await DataService.getApplication(config?.name);
	if (!existingApp && !allowedUnmanagedActions.includes(config.action)) {
		throw new Error(`App not found.`);
	}

	const title = existingApp?.title || config.name;
	const actionVerbs = module.nlp.conjugate(config.action);
	await module.updateJobProgress(job, `${title} app is ${actionVerbs.gerund}...`);
	const containers = await module.findContainersByAppName(config.name);
	if (containers.length === 0) {
		throw new Error(`Containers for app '${config.name}' not found.`);
	}
	
	const container = containers[0];
	const composeProject = container.labels?.comDockerComposeProject ?? false;
	if (composeProject === false) {
		throw new Error(`${title} app is not set up to perform ${config.action} action.`);
	}
	if (['start', 'restart', 'recreate'].includes(config.action) && !await holdsVirtualIp() && !await isNodeApp(module, config.name)) {
		throw new Error('Apps run only on the node holding the virtual IP.');
	}
	if (['start', 'restart', 'recreate'].includes(config.action)) {
		const action = ({ start: 'starting this app', restart: 'restarting this app', recreate: 'recreating this app' })[config.action];
		await ensurePortsAvailable(module, config.name, action);
	}
	
	let action = [config.action];
	if (config.action === 'recreate') {
		action = ['up', '-d', '--force-recreate', '--remove-orphans'];
	}
	if (config.action === 'uninstall') {
		action = ['down', '-v'];
	}
	const composeProjectDir = container.labels?.comDockerComposeProjectWorkingDir || path.join(module.appsDir, composeProject, module.composeDir);
	let isLatestSetup = true;
	if (config.action === 'recreate') {
		const templates = await module.refreshTemplates();
		const template = module.findTemplateByAppName(templates, config.name);
		if (template) {
			isLatestSetup = await downloadComposeFile(job, module, template, config.name, composeProjectDir);
		} else if (templates.length === 0 && !(await module.readCustomApp(config.name))) {
			isLatestSetup = false;
			await module.updateJobProgress(job, `Could not download the latest ${title} setup, recreating with the previous one...`);
		}
		await module.ensureAppDirEnv(composeProjectDir);
		if (template) {
			await DataService.updateApplication(config.name, module.templateDetails(template, config.name));
			module.eventEmitter.emit('configured:updated');
		}

		await module.updateJobProgress(job, `Downloading ${title}...`);
		const parsePullProgress = dockerPullProgressParser();
		await dockerCompose.pullAll({
			cwd: composeProjectDir,
			composeOptions: [['-p', composeProject], ['--progress', 'json']],
			commandOptions: [['--policy', 'missing']],
			callback: (chunk) => {
				const progress = parsePullProgress(chunk);
				if (progress) {
					module.updateJobProgress(job, `Downloading ${title}...`, progress);
				}
			}
		});
		await module.updateJobProgress(job, `${title} app is ${actionVerbs.gerund}...`);
	}
	
	const composeFiles = (existingApp ? [] : (container.labels?.comDockerComposeProjectConfigFiles || '').split(',').filter(Boolean));
	await execa('docker', ['compose', '-p', composeProject, ...composeFiles.flatMap((file) => { return ['-f', file]; }), ...action], {
		cwd: composeProjectDir
	});
	if (config.action === 'uninstall') {
		await DataService.deleteApplication(config.name);
		try {
			const dataset = `${module.appsDataset}/${existingApp.name}`;
			const policies = await sanoid.getPolicies([dataset]);
			if (policies[dataset]?.mode === 'enabled') {
				await sanoid.setMode(dataset, 'paused');
			}
		} catch (error) {
			log.error(`Could not pause the ${existingApp.name} snapshots: ${error.message}`);
		}
		module.eventEmitter.emit('configured:updated');
	}
	if (['recreate', 'uninstall'].includes(config.action)) {
		module.eventEmitter.emit('app:changed', { name: config.name });
	}
	if (config.action === 'recreate' && !isLatestSetup) {
		return `${title} app recreated with its previous setup. The latest one could not be downloaded, try again in a few minutes.`;
	}
	return `${title} app ${actionVerbs.pastTense}.`;
};

const findContainer = async (id) => {
	const containers = camelcaseKeys(await docker.listContainers({ all: true }), { deep: true });
	return containers.find((container) => { return container.id === id; });
};

const performServiceAction = async (job, module) => {
	const { config } = job.data;
	if (!allowedServiceActions.includes(config?.action)) {
		throw new Error(`Not allowed to perform ${config?.action} on services.`);
	}

	const container = await findContainer(config?.id);
	if (!container) {
		throw new Error(`Service not found.`);
	}

	if (config.action === 'remove' && container.labels?.comDockerComposeProject) {
		throw new Error(`Not allowed to perform ${config.action} on services.`);
	}
	
	const serviceName = container.labels?.comDockerComposeService || container.names?.[0]?.replace(/^\//, '');
	const actionVerbs = module.nlp.conjugate(config.action);
	await module.withAppLock(container.labels?.comDockerComposeProject || container.id, async () => {
		if (!(await findContainer(container.id))) {
			throw new Error(`Service not found.`);
		}

		await module.updateJobProgress(job, `${serviceName} service is ${actionVerbs.gerund}...`);
		if (config.action === 'remove') {
			await docker.getContainer(container.id).remove({ force: true });
		} else {
			if (['start', 'restart'].includes(config.action) && container.labels?.comDockerComposeProject) {
				await ensurePortsAvailable(module, container.labels.comDockerComposeProject, config.action === 'start' ? 'starting this service' : 'restarting this service', container.labels.comDockerComposeService);
			}
			await docker.getContainer(container.id)[config.action]();
		}
	});
	return `${serviceName} service ${actionVerbs.pastTense}.`;
};

export default {
	name: 'perform_action',
	commands: {
		'app:service:performAction': { job: 'app:service:performAction', parallel: true },
		'app:performAction': { job: 'app:performAction', parallel: (config) => { return String(config?.action ?? '').toLowerCase() !== 'recreate'; } }
	},
	jobs: {
		'app:performAction': (job, module) => {
			return module.withAppLock(job.data?.config?.name, () => { return performAppAction(job, module); });
		},
		'app:service:performAction': performServiceAction
	}
};

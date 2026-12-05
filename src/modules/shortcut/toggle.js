import DataService from '../../database/data_service.js';
import * as traefikConfig from '../../utils/traefik_config.js';
import { assertShortcutHere } from '../../utils/shortcut_owner.js';

const toggleShortcut = async (job, module) => {
	const { config } = job.data;
	const existingShortcut = await DataService.getShortcut(config?.name);
	if (!existingShortcut) {
		throw new Error(`Shortcut not found.`);
	}

	await assertShortcutHere(existingShortcut.url);
	const existingConfig = (await traefikConfig.readAll()).find((entry) => { return traefikConfig.match(entry, existingShortcut); });
	if (!existingConfig) {
		throw new Error(`${existingShortcut.title} shortcut doesn't use the proxy.`);
	}

	const isEnabled = (config.isEnabled === true);
	await module.updateJobProgress(job, `${existingShortcut.title} shortcut is ${(isEnabled ? 'enabling' : 'disabling')}...`);
	if (!await traefikConfig.setEnabled(existingConfig.name, isEnabled)) {
		throw new Error(`${existingShortcut.title} shortcut could not be ${(isEnabled ? 'enabled' : 'disabled')}, try again.`);
	}

	module.eventEmitter.emit('configured:updated');
	return `${existingShortcut.title} shortcut ${(isEnabled ? 'enabled' : 'disabled')}.`;
};

export default {
	name: 'toggle',
	commands: {
		'shortcut:toggle': { job: 'shortcut:toggle' }
	},
	jobs: {
		'shortcut:toggle': toggleShortcut
	}
};

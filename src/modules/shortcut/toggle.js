import DataService from '../../database/data_service.js';
import * as traefikConfigUtils from '../../utils/traefik_config.js';
import * as shortcutsUtils from '../../utils/shortcuts.js';

const toggleShortcut = async (job, module) => {
	const { config } = job.data;
	const existingShortcut = await DataService.getShortcut(config?.name);
	if (!existingShortcut) {
		throw new Error(`Shortcut not found.`);
	}

	await shortcutsUtils.assertShortcutHere(existingShortcut.url);
	const existingConfig = (await traefikConfigUtils.readAll()).find((entry) => { return traefikConfigUtils.match(entry, existingShortcut); });
	if (!existingConfig) {
		throw new Error(`${existingShortcut.title} shortcut doesn't use the proxy.`);
	}

	const isEnabled = (config.isEnabled === true);
	await module.updateJobProgress(job, `${existingShortcut.title} shortcut is ${(isEnabled ? 'enabling' : 'disabling')}...`);
	if (!await traefikConfigUtils.setEnabled(existingConfig.name, isEnabled)) {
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

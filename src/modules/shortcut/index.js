import BaseModule from '../base.js';
import { CONFIG_ASSETS_DIR } from '../../utils/pool.js';

class ShortcutModule extends BaseModule {
	#shortcutIconsDir = `${CONFIG_ASSETS_DIR}/shortcuts`;

	constructor() {
		super('shortcut');
	}

	get shortcutIconsDir() {
		return this.#shortcutIconsDir;
	}
}

export default () => {
	return new ShortcutModule();
};

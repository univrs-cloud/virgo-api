import BaseModule from '../base.js';
import * as poolUtils from '../../utils/pool.js';

class ShortcutModule extends BaseModule {
	#shortcutIconsDir = `${poolUtils.CONFIG_ASSETS_DIR}/shortcuts`;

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

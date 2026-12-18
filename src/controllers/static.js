import path from 'path';
import { fileURLToPath } from 'url';
import express from 'express';
import * as poolUtils from '../utils/pool.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const folderPath = path.join(__dirname, '..', '..', '..', '..', 'virgo-ui/app/dist');
const staticMiddleware = express.static(folderPath, {
	index: false,
	dotfiles: 'deny',
	etag: false
});

/** Icons stored under messier config; path mirrors URL /assets/img/... */
const appsIconsDir = path.join(poolUtils.CONFIG_ASSETS_DIR, 'apps');
const shortcutsIconsDir = path.join(poolUtils.CONFIG_ASSETS_DIR, 'shortcuts');
const configIconsOptions = { index: false, dotfiles: 'deny', etag: false };

/**
 * Controller for serving static files and the root HTML.
 * Serves app and shortcut icons from /messier/.config/ at /assets/img/apps and /assets/img/shortcuts.
 */
export {
	folderPath,
	staticMiddleware,
	appsIconsDir,
	shortcutsIconsDir,
	configIconsOptions
};

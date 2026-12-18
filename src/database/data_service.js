import * as database from './index.js';
import * as nodeDatabase from './node.js';
import Configuration from './models/Configuration.js';
import Session from './models/Session.js';
import { Application, Shortcut, ItemOrder } from './models/associations.js';
import * as traefikConfigUtils from '../utils/traefik_config.js';
import * as coreAppsUtils from '../utils/core_apps.js';
import { createLog } from '../utils/log.js';

const log = createLog('database:data_service');

const DEFAULT_CONFIGURATION = {
	location: {
		latitude: '45.749',
		longitude: '21.227'
	},
	smtp: null,
	trustedProxies: []
};

class DataService {
	static async initialize() {
		if (!await database.ensureOpen() || !await nodeDatabase.ensureOpen()) {
			return false;
		}

		try {
			await Configuration.sync({ force: false });
			await Application.sync({ force: false });
			await Shortcut.sync({ force: false });
			await ItemOrder.sync({ force: false });
			await Session.sync({ force: false });
			log.info(`Database models synchronized.`);
			await Application.update({ canBeRemoved: false }, { where: { name: coreAppsUtils.getCoreApps(), canBeRemoved: true } });
			return true;
		} catch (error) {
			log.error(`Unable to connect to the database:`, error);
			return false;
		}
	}

	static async getConfiguration() {
		if (!await nodeDatabase.ensureOpen()) {
			return structuredClone(DEFAULT_CONFIGURATION);
		}

		try {
			const configs = await Configuration.findAll();
			const configuration = {};
			for (const config of configs) {
				try {
					configuration[config.key] = JSON.parse(config.value);
				} catch (error) {
					configuration[config.key] = config.value;
				}
			}
			return configuration;
		} catch (error) {
			log.error(`Error reading configuration from database:`, error);
			// Return default configuration if database read fails
			return structuredClone(DEFAULT_CONFIGURATION);
		}
	}

	static async setConfiguration(key, value) {
		if (!await nodeDatabase.ensureOpen()) {
			return false;
		}

		try {
			const stringValue = typeof value === 'string' ? value : JSON.stringify(value);
			await Configuration.upsert({
				key: key,
				value: stringValue
			});
			return true;
		} catch (error) {
			log.error(`Error writing configuration key '${key}' to database:`, error);
			return false;
		}
	}

	static async deleteConfiguration(key) {
		if (!await nodeDatabase.ensureOpen()) {
			return false;
		}

		try {
			await Configuration.destroy({ where: { key } });
			return true;
		} catch (error) {
			log.error(`Error deleting configuration key '${key}' from database:`, error);
			return false;
		}
	}

	static async updateConfiguration(updates) {
		if (!await nodeDatabase.ensureOpen()) {
			return false;
		}

		try {
			for (const [key, value] of Object.entries(updates)) {
				await this.setConfiguration(key, value);
			}
			return true;
		} catch (error) {
			log.error(`Error updating configuration in database:`, error);
			return false;
		}
	}

	// Application methods
	static async getApplications() {
		if (!await database.ensureOpen()) {
			return [];
		}

		try {
			const applications = await Application.findAll({
				raw: true
			});
			return applications;
		} catch (error) {
			log.error(`Error reading applications from database:`, error);
			return [];
		}
	}

	static async getApplication(name) {
		if (!await database.ensureOpen()) {
			return null;
		}

		try {
			const application = await Application.findOne({
				where: { name },
				raw: true
			});
			return application;
		} catch (error) {
			log.error(`Error reading application '${name}' from database:`, error);
			return null;
		}
	}

	static async hasApplication(name) {
		if (!await database.ensureOpen()) {
			return null;
		}

		try {
			return (await Application.count({ where: { name } }) > 0);
		} catch (error) {
			log.error(`Error reading application '${name}' from database:`, error);
			return null;
		}
	}

	static async setApplication(applicationData) {
		if (!await database.ensureOpen()) {
			return false;
		}

		try {
			const [ entry ] = await Application.upsert({
				name: applicationData.name,
				category: applicationData.category,
				title: applicationData.title,
				icon: applicationData.icon,
				canBeRemoved: applicationData.canBeRemoved,
				canEmbed: applicationData.canEmbed ?? null,
			}, { returning: true });
			const application = entry.get({ plain: true });
			const order = await DataService.getNextOrderForCategory(application.category);
			await DataService.setItemOrder(application.id, 'app', order);
			return true;
		} catch (error) {
			log.error(`Error writing application '${applicationData.name}' to database:`, error);
			return false;
		}
	}
	
	static async updateApplication(name, changes) {
		if (!await database.ensureOpen()) {
			return false;
		}

		try {
			const application = await Application.findOne({
				where: { name }
			});
			if (!application) {
				return false;
			}

			const isNewCategory = (changes.category !== undefined && String(changes.category).toLowerCase() !== String(application.category ?? '').toLowerCase());
			await application.update(changes);
			if (isNewCategory) {
				const order = await DataService.getNextOrderForCategory(changes.category);
				await DataService.setItemOrder(application.id, 'app', order);
			}
			return true;
		} catch (error) {
			log.error(`Error updating application '${name}' in database:`, error);
			return false;
		}
	}

	static async deleteApplication(name) {
		if (!await database.ensureOpen()) {
			return false;
		}

		try {
			const application = await Application.findOne({
				where: { name }
			});
			if (!application) {
				return false;
			}

			await DataService.deleteItemOrder(application.id, 'app');
			const deleted = await Application.destroy({
				where: { name }
			});
			return deleted > 0;
		} catch (error) {
			log.error(`Error deleting application '${name}' from database:`, error);
			return false;
		}
	}

	// Shortcut methods
	static async getShortcuts() {
		if (!await database.ensureOpen()) {
			return [];
		}

		try {
			const shortcuts = await Shortcut.findAll({
				raw: true
			});
			return await traefikConfigUtils.enrichShortcuts(shortcuts);
		} catch (error) {
			log.error(`Error reading shortcuts from database:`, error);
			return [];
		}
	}

	static async getShortcut(name) {
		if (!await database.ensureOpen()) {
			return null;
		}

		try {
			const shortcut = await Shortcut.findOne({
				where: { name },
				raw: true
			});
			return shortcut;
		} catch (error) {
			log.error(`Error reading shortcut '${name}' from database:`, error);
			return null;
		}
	}

	static async setShortcut(shortcutData) {
		if (!await database.ensureOpen()) {
			return false;
		}

		try {
			const { traefik, ...shortcutFields } = shortcutData;
			
			// Get existing shortcut if updating (by id) to find old traefik config
			let existingShortcut = null;
			if (shortcutFields.id) {
				existingShortcut = await Shortcut.findByPk(shortcutFields.id, { raw: true });
			}
			
			const [ entry ] = await Shortcut.upsert({
				id: shortcutFields.id,
				name: shortcutFields.name,
				category: shortcutFields.category,
				title: shortcutFields.title,
				icon: shortcutFields.icon,
				url: shortcutFields.url
			}, { returning: true });
			const shortcut = entry.get({ plain: true });
			const order = await DataService.getNextOrderForCategory(shortcut.category);
			await DataService.setItemOrder(shortcut.id, 'shortcut', order);
			
			// Handle Traefik config
			// Find existing config using OLD url (if updating) or new url (if creating)
			const configs = await traefikConfigUtils.readAll();
			const oldUrl = existingShortcut?.url || shortcutFields.url;
			const existingConfig = configs.find((c) => traefikConfigUtils.match(c, { url: oldUrl }));
			
			if (traefik === null) {
				// Explicitly set to null - delete existing config
				if (existingConfig) {
					await traefikConfigUtils.remove(existingConfig.subdomain);
				}
			} else if (traefik) {
				// Delete old config if subdomain changed
				if (existingConfig && existingConfig.subdomain !== traefik.subdomain) {
					await traefikConfigUtils.remove(existingConfig.subdomain);
				}
				// Write new/updated config using subdomain as filename
				await traefikConfigUtils.write(traefik.subdomain, {
					subdomain: traefik.subdomain,
					backendUrl: traefik.backendUrl,
					isAuthRequired: traefik.isAuthRequired ?? true,
					isEnabled: existingConfig?.isEnabled ?? true
				});
			}
			
			return true;
		} catch (error) {
			log.error(`Error writing shortcut '${shortcutData.name}' to database:`, error);
			return false;
		}
	}
	
	static async deleteShortcut(name) {
		if (!await database.ensureOpen()) {
			return false;
		}

		try {
			const shortcut = await Shortcut.findOne({
				where: { name }
			});
			if (!shortcut) {
				return false;
			}
			
			// Find and delete associated Traefik config file (if it exists)
			const configs = await traefikConfigUtils.readAll();
			const existingConfig = configs.find((c) => traefikConfigUtils.match(c, { url: shortcut.url }));
			if (existingConfig) {
				await traefikConfigUtils.remove(existingConfig.subdomain);
			}
			
			await DataService.deleteItemOrder(shortcut.id, 'shortcut');
			const deleted = await Shortcut.destroy({
				where: { name }
			});
			
			return deleted > 0;
		} catch (error) {
			log.error(`Error deleting shortcut '${name}' from database:`, error);
			return false;
		}
	}

	static async setItemOrder(itemId, type, order) {
		if (!await nodeDatabase.ensureOpen()) {
			return false;
		}

		try {
			await ItemOrder.upsert({
				itemId: itemId,
				type: type,
				order: order
			});
			return true;
		} catch (error) {
			log.error(`Error writing item order for ${itemId} (${type}) to database:`, error);
			return false;
		}
	}

	static async deleteItemOrder(itemId, type) {
		if (!await nodeDatabase.ensureOpen()) {
			return false;
		}

		try {
			const deleted = await ItemOrder.destroy({
				where: { 
					itemId: itemId,
					type: type
				}
			});
			return deleted > 0;
		} catch (error) {
			log.error(`Error deleting item order for ${itemId} (${type}):`, error);
			return false;
		}
	}

	static async getConfigured() {
		if (!await database.ensureOpen() || !await nodeDatabase.ensureOpen()) {
			return [];
		}

		try {
			const applications = await Application.findAll();
			const shortcuts = await Shortcut.findAll();
			const orders = await ItemOrder.findAll({ raw: true });
			const orderOf = (type, itemId) => {
				return orders.find((entry) => { return entry.type === type && entry.itemId === itemId; })?.order ?? null;
			};
			const appEntries = applications.map((app) => {
				const data = app.get({ plain: true });
				return { ...data, type: 'app', order: orderOf('app', data.id) };
			});
			const shortcutEntries = shortcuts.map((shortcut) => {
				const data = shortcut.get({ plain: true });
				return { ...data, type: 'shortcut', order: orderOf('shortcut', data.id) };
			});
			const enrichedShortcutEntries = await traefikConfigUtils.enrichShortcuts(shortcutEntries);
			return [...appEntries, ...enrichedShortcutEntries];
		} catch (error) {
			log.error(`Error getting configured items:`, error);
			return [];
		}
	}

	static async getNextOrderForCategory(category) {
		if (!await database.ensureOpen() || !await nodeDatabase.ensureOpen()) {
			return 1;
		}

		try {
			const applications = await Application.findAll({ where: { category }, attributes: ['id'], raw: true });
			const shortcuts = await Shortcut.findAll({ where: { category }, attributes: ['id'], raw: true });
			const orders = await ItemOrder.findAll({ raw: true });
			const allOrders = orders.filter((entry) => {
				return (entry.type === 'app' && applications.some((app) => { return app.id === entry.itemId; }))
					|| (entry.type === 'shortcut' && shortcuts.some((shortcut) => { return shortcut.id === entry.itemId; }));
			}).map((entry) => { return entry.order; });
			const maxOrder = allOrders.length > 0 ? Math.max(...allOrders) : 0;
			return maxOrder + 1;
		} catch (error) {
			log.error(`Error getting next order for category '${category}':`, error);
			return 1;
		}
	}

	static async getSessions() {
		if (!await nodeDatabase.ensureOpen()) {
			return [];
		}

		try {
			const sessions = await Session.findAll({
				order: [['lastSeenAt', 'DESC']]
			});
			return sessions.map((session) => { return session.get({ plain: true }); });
		} catch (error) {
			log.error(`Error reading sessions from database:`, error);
			return [];
		}
	}

	static async setSession(sessionData) {
		if (!await nodeDatabase.ensureOpen()) {
			return false;
		}

		try {
			await Session.upsert(sessionData);
			return true;
		} catch (error) {
			log.error(`Error writing session to database:`, error);
			return false;
		}
	}

	static async updateSession(hash, values) {
		if (!await nodeDatabase.ensureOpen()) {
			return false;
		}

		try {
			const [updated] = await Session.update(values, {
				where: { hash }
			});
			return updated > 0;
		} catch (error) {
			log.error(`Error updating session in database:`, error);
			return false;
		}
	}

	static async deleteSessions(hashes) {
		if (!await nodeDatabase.ensureOpen()) {
			return false;
		}

		try {
			const deleted = await Session.destroy({
				where: { hash: hashes }
			});
			return deleted > 0;
		} catch (error) {
			log.error(`Error deleting sessions from database:`, error);
			return false;
		}
	}

	static async close() {
		try {
			await database.sequelize.close();
			await nodeDatabase.sequelize.close();
			log.info(`Database connection closed.`);
		} catch (error) {
			log.error(`Error closing database connection:`, error);
		}
	}
}

export default DataService;

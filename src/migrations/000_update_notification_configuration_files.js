import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import DataService from '../database/data_service.js';
import smtp from '../modules/configuration/smtp.js';
import { createLog } from '../utils/log.js';

const log = createLog('migrations');

const { updateNotificationConfigurationFiles } = smtp;
const isMainModule = path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1]);

const DATABASE_FILE = '/messier/.config/node.db';

const databaseExists = async () => {
	try {
		await fs.access(DATABASE_FILE);
		return true;
	} catch (error) {
		return false;
	}
};

const updateNotificationConfiguration = async () => {
	try {
		// Check if a database already exists; if not, skip
		if (!(await databaseExists())) {
			log.info(`No database file found. Skipping notification configuration update.`);
			return;
		}

		// Initialize database
		await DataService.initialize();

		await updateNotificationConfigurationFiles();

		log.info(`Notification configuration updated successfully!`);
	} catch (error) {
		log.error(`Notification configuration update failed:`, error);
	}
};

if (isMainModule) {
	updateNotificationConfiguration();
}

export default updateNotificationConfiguration;

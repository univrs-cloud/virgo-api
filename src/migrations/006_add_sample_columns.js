import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import { createLog } from '../utils/log.js';

const log = createLog('migrations');

const isMainModule = path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1]);

const STATS_DATABASE_FILE = '/messier/.config/stats.db';

const exists = async (target) => {
	try {
		await fs.access(target);
		return true;
	} catch (error) {
		return false;
	}
};

const COLUMNS = [
	{ name: 'arc', definition: 'INTEGER NOT NULL DEFAULT 0' },
	{ name: 'cpuTemperature', definition: 'REAL' }
];

const addSampleColumns = async () => {
	try {
		if (!await exists(STATS_DATABASE_FILE)) {
			log.info(`No stats database file found. Skipping the sample columns.`);
			return;
		}

		const { sequelize } = await import('../database/stats.js');
		const { QueryTypes } = await import('sequelize');

		const columns = await sequelize.query('PRAGMA table_info(`Samples`)', { type: QueryTypes.SELECT });
		if (columns.length === 0) {
			log.info(`No Samples table found. Skipping the sample columns.`);
			return;
		}

		for (const { name, definition } of COLUMNS) {
			if (columns.some((column) => { return column.name.toLowerCase() === name.toLowerCase(); })) {
				continue;
			}

			await sequelize.query(`ALTER TABLE \`Samples\` ADD COLUMN \`${name}\` ${definition}`);
			log.info(`Added the ${name} column to Samples.`);
		}
	} catch (error) {
		log.error(`Adding the sample columns failed:`, error);
	}
};

if (isMainModule) {
	addSampleColumns();
}

export default addSampleColumns;

import { createDatabase } from './connection.js';
import { POOL_SETTINGS_DIR } from '../utils/pool.js';

const { sequelize, hasPool, open, ensureOpen } = createDatabase({ file: `${POOL_SETTINGS_DIR}/virgo.db`, logName: 'database', label: 'the database' });

if (hasPool()) {
	await open();
}

export { sequelize, open, ensureOpen };

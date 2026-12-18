import { createDatabase } from './connection.js';
import { NODE_CONFIG_DIR } from '../utils/pool.js';

const { sequelize, hasPool, open, ensureOpen } = createDatabase({ file: `${NODE_CONFIG_DIR}/virgo.db`, logName: 'database', label: 'the database' });

if (hasPool()) {
	await open();
}

export { sequelize, open, ensureOpen };

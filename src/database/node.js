import { createDatabase } from './connection.js';
import { POOL_SETTINGS_DIR } from '../utils/pool.js';

const { sequelize, hasPool, open, ensureOpen } = createDatabase({ file: `${POOL_SETTINGS_DIR}/node.db`, logName: 'database:node', label: 'the node database' });

if (hasPool()) {
	await open();
}

export { sequelize, open, ensureOpen };

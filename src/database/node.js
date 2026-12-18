import { createDatabase } from './connection.js';
import * as poolUtils from '../utils/pool.js';

const { sequelize, hasPool, open, ensureOpen } = createDatabase({ file: `${poolUtils.NODE_CONFIG_DIR}/node.db`, logName: 'database:node', label: 'the node database' });

if (hasPool()) {
	await open();
}

export { sequelize, open, ensureOpen };

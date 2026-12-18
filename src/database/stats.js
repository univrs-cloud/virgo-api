import { createDatabase } from './connection.js';
import { NODE_CONFIG_DIR } from '../utils/pool.js';

const { sequelize, ensureOpen } = createDatabase({ file: `${NODE_CONFIG_DIR}/stats.db`, logName: 'database:stats', label: 'the stats database' });

export { sequelize, ensureOpen };

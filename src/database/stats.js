import { createDatabase } from './connection.js';
import { POOL_SETTINGS_DIR } from '../utils/pool.js';

const { sequelize, ensureOpen } = createDatabase({ file: `${POOL_SETTINGS_DIR}/stats.db`, logName: 'database:stats', label: 'the stats database' });

export { sequelize, ensureOpen };

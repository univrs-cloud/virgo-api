import { createDatabase } from './connection.js';
import * as poolUtils from '../utils/pool.js';

const { sequelize, ensureOpen } = createDatabase({ file: `${poolUtils.NODE_CONFIG_DIR}/stats.db`, logName: 'database:stats', label: 'the stats database' });

export { sequelize, ensureOpen };

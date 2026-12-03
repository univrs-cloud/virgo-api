import fs from 'fs';
import path from 'path';
import sqlite3 from 'sqlite3';
import { Sequelize } from 'sequelize';
import { createLog } from '../utils/log.js';

const log = createLog('database:node');

const NODE_DATABASE_FILE = '/messier/.config/node.db';
const READ = sqlite3.OPEN_READWRITE;
const READ_WRITE_CREATE = sqlite3.OPEN_READWRITE | sqlite3.OPEN_CREATE;

let opened = false;
let opening = null;

const hasPool = () => {
	return fs.existsSync(path.dirname(NODE_DATABASE_FILE));
};

const sequelize = new Sequelize({
	dialect: 'sqlite',
	storage: NODE_DATABASE_FILE,
	dialectOptions: { mode: (hasPool() ? READ_WRITE_CREATE : READ) },
	logging: false
});

const open = async () => {
	sequelize.options.dialectOptions.mode = READ_WRITE_CREATE;
	sequelize.connectionManager.connections = {};
	sequelize.connectionManager.initPools();
	await sequelize.query('PRAGMA journal_mode = WAL;');
	await sequelize.query('PRAGMA busy_timeout = 5000;');
	await sequelize.query('PRAGMA synchronous = NORMAL;');
	opened = true;
};

const ensureOpen = async () => {
	if (opened) {
		return true;
	}

	if (!hasPool()) {
		return false;
	}

	opening = opening ?? (async () => {
		try {
			await open();
		} catch (error) {
			log.error('Unable to open the node database on the pool:', error);
		} finally {
			opening = null;
		}
	})();
	await opening;
	return opened;
};

if (hasPool()) {
	await open();
}

export { sequelize, open, ensureOpen };

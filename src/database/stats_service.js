import { Op } from 'sequelize';
import * as database from './stats.js';
import Sample from './models/Sample.js';
import { createLog } from '../utils/log.js';

const log = createLog('database:stats_service');

let sampleColumns = null;

const ensureReady = async () => {
	if (!await database.ensureOpen()) {
		return false;
	}

	if (!sampleColumns) {
		await Sample.sync({ force: false });
		const columns = await database.sequelize.getQueryInterface().describeTable(Sample.getTableName());
		sampleColumns = Object.keys(Sample.getAttributes()).filter((name) => { return columns[name]; });
	}
	return true;
};

class StatsService {
	static async getSamples(since) {
		try {
			if (!await ensureReady()) {
				return [];
			}

			const samples = await Sample.findAll({
				attributes: sampleColumns,
				where: { time: { [Op.gt]: since } },
				order: [['time', 'ASC']],
				raw: true
			});
			return samples.map(({ cpuTemperature, ...sample }) => { return { ...sample, cpuSensors: { temperature: cpuTemperature } }; });
		} catch (error) {
			log.error(`Error reading stats samples from database:`, error);
			return [];
		}
	}

	static async saveSamples(samples, expiredBefore) {
		try {
			if (!await ensureReady()) {
				return false;
			}

			await database.sequelize.transaction(async (transaction) => {
				await Sample.bulkCreate(samples.map(({ cpuSensors, ...sample }) => { return { ...sample, cpuTemperature: cpuSensors?.temperature }; }), { fields: sampleColumns, ignoreDuplicates: true, transaction });
				await Sample.destroy({ where: { time: { [Op.lte]: expiredBefore } }, transaction });
			});
			return true;
		} catch (error) {
			log.error(`Error writing stats samples to database:`, error);
			return false;
		}
	}
}

export default StatsService;

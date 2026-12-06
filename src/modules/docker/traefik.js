import { promises as fs } from 'fs';
import net from 'net';
import path from 'path';
import { execa } from 'execa';
import * as certificate from '../../utils/certificate.js';
import { createLog } from '../../utils/log.js';

const log = createLog('docker:traefik');

const APP_NAME = 'traefik';
const CROWDSEC_SERVICE = 'crowdsec';
const TRAEFIK_SERVICE = 'traefik';
const BANS_REFRESH_INTERVAL_MS = 60 * 1000;
const RULES_UPDATE_INTERVAL_MS = 24 * 60 * 60 * 1000;
const ACCESS_LOG_MAX_BYTES = 100 * 1024 * 1024;
const DURATION_UNITS = { h: 60 * 60 * 1000, m: 60 * 1000, s: 1000 };
const NOTHING_TO_UPGRADE = 'Nothing to install or remove.';
let pendingLoad = null;
let certificates = null;
let rulesUpdatedAt = 0;

const findServiceContainer = (module, service) => {
	return module.toArray(module.getState('containers')).find((container) => {
		return String(container.labels?.comDockerComposeProject ?? '').toLowerCase() === APP_NAME && String(container.labels?.comDockerComposeService ?? '').toLowerCase() === service && container.state === 'running';
	});
};

const findCrowdsecContainer = (module) => {
	return findServiceContainer(module, CROWDSEC_SERVICE);
};

const requireCrowdsecContainer = (module) => {
	const container = findCrowdsecContainer(module);
	if (!container) {
		throw new Error('Blocking is not running. Start Traefik and try again.');
	}

	return container;
};

const exec = async (container, args) => {
	return await execa('docker', ['exec', container.id, ...args], { reject: false });
};

const normalizeAddress = (value) => {
	const address = String(value ?? '').trim().toLowerCase();
	const [ip, prefix, ...rest] = address.split('/');
	const version = net.isIP(ip ?? '');
	if (version === 0 || rest.length > 0 || (prefix !== undefined && !(/^\d{1,3}$/.test(prefix) && Number(prefix) <= (version === 4 ? 32 : 128)))) {
		throw new Error('Enter a valid IP address.');
	}

	return address;
};

const toMilliseconds = (duration) => {
	const text = String(duration ?? '');
	if (text.startsWith('-')) {
		return null;
	}

	let total = 0;
	for (const [, amount, unit] of text.matchAll(/(\d+(?:\.\d+)?)(h|m|s)(?![a-z])/g)) {
		total += Number(amount) * DURATION_UNITS[unit];
	}
	return total;
};

const readBans = async (container) => {
	const { stdout, exitCode } = await exec(container, ['cscli', 'decisions', 'list', '-o', 'json', '--limit', '0']);
	if (exitCode !== 0) {
		throw new Error('cscli decisions list failed');
	}

	const now = Date.now();
	const bans = new Map();
	for (const alert of JSON.parse(stdout || '[]')) {
		const since = Date.parse(alert.created_at);
		for (const decision of (alert.decisions ?? [])) {
			const remaining = toMilliseconds(decision.duration);
			if (String(decision.type).toLowerCase() !== 'ban' || remaining === null || !decision.value) {
				continue;
			}

			const ip = String(decision.value).toLowerCase();
			const until = Math.round((now + remaining) / 60000) * 60000;
			const ban = bans.get(ip) ?? { ip, scenarios: [], since, until };
			ban.scenarios = [...new Set([...ban.scenarios, String(decision.scenario ?? '')])].filter(Boolean);
			ban.since = Math.min(ban.since, since);
			ban.until = Math.max(ban.until, until);
			bans.set(ip, ban);
		}
	}
	return [...bans.values()];
};

const readCertificates = async () => {
	certificates = await certificate.list();
};

const loadState = async (module) => {
	if (!pendingLoad) {
		pendingLoad = (async () => {
			const container = findCrowdsecContainer(module);
			if (!container) {
				module.setState('traefik', false);
				module.emitState('traefik');
				return;
			}

			module.setState('traefik', { bans: await readBans(container), ...certificates });
			module.emitState('traefik');
		})().finally(() => {
			pendingLoad = null;
		});
	}
	return await pendingLoad;
};

const refreshBans = async (module) => {
	if (!findCrowdsecContainer(module)) {
		return;
	}

	await loadState(module)
		.catch((error) => { log.error('Blocked IPs:', error); });
};

const refreshCertificates = async (module) => {
	await readCertificates();
	const state = module.getState('traefik');
	if (state) {
		module.setState('traefik', { ...state, ...certificates });
		module.emitState('traefik');
	}
};

const trimAccessLog = async (module) => {
	const file = path.join(module.appsDir, APP_NAME, 'logs', 'access.log');
	const stats = await fs.stat(file).catch(() => { return null; });
	if (stats && stats.size > ACCESS_LOG_MAX_BYTES) {
		await fs.truncate(file, 0);
	}
};

const updateRules = async (module) => {
	const container = findCrowdsecContainer(module);
	if (!container || Date.now() - rulesUpdatedAt < RULES_UPDATE_INTERVAL_MS) {
		return;
	}

	rulesUpdatedAt = Date.now();
	const update = await exec(container, ['cscli', 'hub', 'update']);
	if (update.exitCode !== 0) {
		throw new Error(`cscli hub update failed: ${update.stderr}`);
	}

	const upgrade = await exec(container, ['cscli', 'hub', 'upgrade']);
	if (upgrade.exitCode !== 0) {
		throw new Error(`cscli hub upgrade failed: ${upgrade.stderr}`);
	}

	if (!String(upgrade.stdout).includes(NOTHING_TO_UPGRADE)) {
		await execa('docker', ['kill', '--signal', 'HUP', container.id]);
	}
};

const maintain = async (module) => {
	await trimAccessLog(module)
		.catch((error) => { log.error('Access log:', error); });
	await updateRules(module)
		.catch((error) => { log.error('Rules update:', error); });
};

const run = async (job, module, task) => {
	return await module.withAppLock(APP_NAME, async () => {
		try {
			return await task(job.data?.config ?? {});
		} finally {
			await loadState(module).catch((error) => { log.error('Blocked IPs:', error); });
		}
	});
};

const unbanIp = async (job, module) => {
	return await run(job, module, async (config) => {
		const address = normalizeAddress(config.ip);
		const container = requireCrowdsecContainer(module);
		await module.updateJobProgress(job, `Unblocking ${address}...`);
		const { exitCode } = await exec(container, ['cscli', 'decisions', 'delete', (address.includes('/') ? '--range' : '--ip'), address]);
		if (exitCode !== 0) {
			throw new Error(`Could not unblock ${address}. Try again later.`);
		}
		return `${address} unblocked.`;
	});
};

const removeUnusedCertificates = async (job, module) => {
	return await run(job, module, async (config) => {
		const requested = (Array.isArray(config.certificates) ? config.certificates : []).map((item) => {
			return `${String(item?.resolver ?? '').toLowerCase()}:${(Array.isArray(item?.domains) ? item.domains : []).map((domain) => { return String(domain).toLowerCase(); }).join(',')}`;
		});
		const unused = (await certificate.list()).certificates.filter((item) => {
			return item.usedBy.length === 0 && requested.includes(`${item.resolver}:${item.domains.join(',')}`);
		});
		if (unused.length === 0) {
			return 'There are no unused certificates to remove.';
		}

		const container = findServiceContainer(module, TRAEFIK_SERVICE);
		if (!container) {
			throw new Error('Traefik is not running. Start Traefik and try again.');
		}

		await module.updateJobProgress(job, 'Stopping Traefik...');
		await execa('docker', ['stop', container.id]);
		let removed = 0;
		try {
			await module.updateJobProgress(job, 'Removing unused certificates...');
			removed = await certificate.remove(unused);
		} finally {
			await module.updateJobProgress(job, 'Starting Traefik...');
			await execa('docker', ['start', container.id]);
			await readCertificates();
		}
		return `${removed} unused ${(removed === 1 ? 'certificate' : 'certificates')} removed and Traefik restarted.`;
	});
};

const loadWhenRunning = async (module) => {
	if (module.getState('traefik') || !findCrowdsecContainer(module)) {
		return;
	}

	await loadState(module)
		.catch((error) => { log.error('Blocked IPs:', error); });
};

const register = (module) => {
	module.declareState({
		traefik: { event: 'app:traefik', audience: 'admin', gated: true }
	});

	module.eventEmitter.on('app:containers:fetched', () => {
		loadWhenRunning(module);
	});
	module.eventEmitter.on('app:changed', () => {
		refreshCertificates(module);
	});
	refreshCertificates(module);
	maintain(module);
	loadWhenRunning(module);

	module.addJobSchedule(
		'app:traefik:certificates:refresh',
		{ pattern: '0 0 0 * * *' }
	);
	module.addJobSchedule(
		'app:traefik:maintain',
		{ pattern: '0 0 * * * *' }
	);
};

export default {
	name: 'traefik',
	register,
	commands: {
		'app:traefik:fetch': {
			handler: async (config, socket, module) => {
				await loadState(module);
				return { status: 'succeeded' };
			}
		},
		'app:traefik:ban:remove': { job: 'app:traefik:ban:remove' },
		'app:traefik:certificates:remove': { job: 'app:traefik:certificates:remove' }
	},
	jobs: {
		'app:traefik:ban:remove': unbanIp,
		'app:traefik:certificates:remove': removeUnusedCertificates,
		'app:traefik:certificates:refresh': async (job, module) => {
			await refreshCertificates(module);
			return ``;
		},
		'app:traefik:maintain': async (job, module) => {
			await maintain(module);
			return ``;
		}
	},
	pollers: [
		{ run: refreshBans, interval: BANS_REFRESH_INTERVAL_MS, audience: 'admin' }
	]
};

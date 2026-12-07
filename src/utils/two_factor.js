import crypto from 'crypto';
import fs from 'fs/promises';
import path from 'path';
import { execa } from 'execa';
import bcrypt from 'bcryptjs';
import docker from './docker_client.js';
import { POOL_SETTINGS_DIR } from './pool.js';

const TWO_FACTOR_GROUP = 'two-factor';
const AUTHELIA_LABELS = ['com.docker.compose.project=authelia', 'com.docker.compose.service=authelia'];
const AUTHELIA_USER = '1000:100';
const RECOVERY_CODES_PATH = path.join(POOL_SETTINGS_DIR, 'recovery_codes.json');
const RECOVERY_CODE_COUNT = 10;
const RECOVERY_CODE_COST = 10;
const URI_PREFIX = 'otpauth://';

const keyOf = (username) => {
	return String(username ?? '').toLowerCase();
};

const normalizeRecoveryCode = (code) => {
	return String(code ?? '').replace(/\s/g, '').toLowerCase();
};

const totp = async (args) => {
	const [container] = await docker.listContainers({ filters: { label: AUTHELIA_LABELS } });
	if (!container) {
		throw new Error('Authelia is not running.');
	}

	return await execa('docker', ['exec', '--user', AUTHELIA_USER, container.Id, 'authelia', 'storage', 'user', 'totp', ...args]);
};

const saveSecret = async (username, secret) => {
	await totp(['generate', username, '--secret', secret, '--force']);
};

const deleteSecret = async (username) => {
	await totp(['delete', username]);
};

const readSecret = async (username) => {
	const { stdout } = await totp(['export', 'uri']);
	for (const line of stdout.split('\n').map((line) => { return line.trim(); }).filter((line) => { return line.startsWith(URI_PREFIX); })) {
		const url = new URL(line);
		const label = decodeURIComponent(url.pathname.slice(1));
		if (keyOf(label.slice(label.lastIndexOf(':') + 1)) === keyOf(username)) {
			return url.searchParams.get('secret');
		}
	}

	return null;
};

const readRecoveryCodes = async () => {
	try {
		const records = JSON.parse(await fs.readFile(RECOVERY_CODES_PATH, 'utf8'));
		return ((records && typeof records === 'object' && !Array.isArray(records)) ? records : {});
	} catch (error) {
		return {};
	}
};

const writeRecoveryCodes = async (records) => {
	await fs.mkdir(POOL_SETTINGS_DIR, { recursive: true, mode: 0o700 });
	const temporary = `${RECOVERY_CODES_PATH}.tmp`;
	await fs.writeFile(temporary, `${JSON.stringify(records, null, '\t')}\n`, { encoding: 'utf8', mode: 0o600 });
	await fs.rename(temporary, RECOVERY_CODES_PATH);
};

const createRecoveryCodes = async (username) => {
	const codes = Array.from({ length: RECOVERY_CODE_COUNT }, () => {
		const raw = crypto.randomBytes(5).toString('hex');
		return `${raw.slice(0, 5)}-${raw.slice(5)}`;
	});
	const records = await readRecoveryCodes();
	records[keyOf(username)] = {
		generatedAt: new Date().toISOString(),
		codes: codes.map((code) => { return { hash: bcrypt.hashSync(normalizeRecoveryCode(code), RECOVERY_CODE_COST), usedAt: null }; })
	};
	await writeRecoveryCodes(records);
	return codes;
};

const findRecoveryCode = async (username, code) => {
	const normalized = normalizeRecoveryCode(code);
	if (!normalized) {
		return -1;
	}

	const codes = (await readRecoveryCodes())[keyOf(username)]?.codes || [];
	return codes.findIndex((entry) => { return !entry.usedAt && bcrypt.compareSync(normalized, entry.hash); });
};

const useRecoveryCode = async (username, index) => {
	const records = await readRecoveryCodes();
	const entry = records[keyOf(username)]?.codes?.[index];
	if (!entry) {
		return;
	}

	entry.usedAt = new Date().toISOString();
	await writeRecoveryCodes(records);
};

const removeRecoveryCodes = async (username) => {
	const records = await readRecoveryCodes();
	if (!records[keyOf(username)]) {
		return;
	}

	delete records[keyOf(username)];
	await writeRecoveryCodes(records);
};

const summarizeRecoveryCodes = async () => {
	const records = await readRecoveryCodes();
	return Object.fromEntries(Object.entries(records).map(([username, record]) => {
		const codes = (Array.isArray(record?.codes) ? record.codes : []);
		return [username, {
			remaining: codes.filter((entry) => { return !entry.usedAt; }).length,
			total: codes.length,
			generatedAt: (record?.generatedAt || null)
		}];
	}));
};

export {
	TWO_FACTOR_GROUP,
	saveSecret,
	deleteSecret,
	readSecret,
	createRecoveryCodes,
	findRecoveryCode,
	useRecoveryCode,
	removeRecoveryCodes,
	summarizeRecoveryCodes
};

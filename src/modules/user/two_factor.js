import fs from 'fs/promises';
import * as yaml from 'js-yaml';
import bcrypt from 'bcryptjs';
import { generateSecret, generateURI, verifySync } from 'otplib';
import * as traefikConfigUtils from '../../utils/traefik_config.js';
import * as twoFactorUtils from '../../utils/two_factor.js';
import { createLog } from '../../utils/log.js';

const log = createLog('user:two_factor');

const PENDING_TTL_MS = 10 * 60 * 1000;
const CLOCK_TOLERANCE_SECONDS = 30;
const ISSUER = 'univrs';
const UNAVAILABLE = 'Two-factor authentication is unavailable right now. Try again in a moment.';
const INVALID_CODE = 'That code is not valid. Try again with a fresh code from your app.';
const pendingSecrets = new Map();

const keyOf = (username) => {
	return String(username ?? '').toLowerCase();
};

const isValidCode = (code, secret) => {
	try {
		return verifySync({ token: String(code ?? '').replace(/\s/g, ''), secret, epochTolerance: CLOCK_TOLERANCE_SECONDS })?.valid === true;
	} catch (error) {
		return false;
	}
};

const readAutheliaUsers = async (module) => {
	return yaml.load(await fs.readFile(module.autheliaUsersFile, 'utf8'));
};

const findAutheliaUser = (autheliaUsersConfig, username) => {
	const user = autheliaUsersConfig?.users?.[username];
	if (!user) {
		throw new Error(`User ${username} not found.`);
	}

	return user;
};

const isEnabled = async (module, username) => {
	const user = findAutheliaUser(await readAutheliaUsers(module), username);
	return (user.groups || []).includes(twoFactorUtils.TWO_FACTOR_GROUP);
};

const setEnabled = async (module, username, isOn) => {
	const autheliaUsersConfig = await readAutheliaUsers(module);
	const user = findAutheliaUser(autheliaUsersConfig, username);
	const groups = (user.groups || []).filter((group) => { return group !== twoFactorUtils.TWO_FACTOR_GROUP; });
	user.groups = (isOn ? [...groups, twoFactorUtils.TWO_FACTOR_GROUP] : groups);
	await fs.writeFile(module.autheliaUsersFile, yaml.dump(autheliaUsersConfig, { indent: 2 }), 'utf8');
};

const load = async (module) => {
	module.setState('twoFactor', await twoFactorUtils.summarizeRecoveryCodes());
	module.emitState('twoFactor');
};

const begin = async (config, socket, module) => {
	if (await isEnabled(module, socket.username)) {
		throw new Error('Two-factor authentication is already on.');
	}

	const secret = generateSecret();
	pendingSecrets.set(keyOf(socket.username), { secret, expiresAt: Date.now() + PENDING_TTL_MS });
	return {
		status: 'succeeded',
		secret,
		otpauthUrl: generateURI({ issuer: (traefikConfigUtils.getDomain() || ISSUER), label: socket.username, secret })
	};
};

const change = async (config, socket, module) => {
	const user = findAutheliaUser(await readAutheliaUsers(module), socket.username);
	if (!config?.password || !bcrypt.compareSync(String(config.password), String(user.password || ''))) {
		throw new Error('Password is incorrect.');
	}

	if (!(user.groups || []).includes(twoFactorUtils.TWO_FACTOR_GROUP)) {
		throw new Error('Two-factor authentication is off.');
	}

	const secret = generateSecret();
	pendingSecrets.set(keyOf(socket.username), { secret, expiresAt: Date.now() + PENDING_TTL_MS });
	return {
		status: 'succeeded',
		secret,
		otpauthUrl: generateURI({ issuer: (traefikConfigUtils.getDomain() || ISSUER), label: socket.username, secret })
	};
};

const confirm = async (config, socket, module) => {
	const pending = pendingSecrets.get(keyOf(socket.username));
	if (!pending || pending.expiresAt < Date.now()) {
		pendingSecrets.delete(keyOf(socket.username));
		throw new Error('Setup took too long. Turn two-factor authentication on again.');
	}

	if (!isValidCode(config?.code, pending.secret)) {
		throw new Error(INVALID_CODE);
	}

	try {
		await twoFactorUtils.saveSecret(socket.username, pending.secret);
	} catch (error) {
		log.error(`Could not save the authenticator app of ${socket.username}:`, error);
		throw new Error(UNAVAILABLE);
	}

	pendingSecrets.delete(keyOf(socket.username));
	const recoveryCodes = await twoFactorUtils.createRecoveryCodes(socket.username);
	await setEnabled(module, socket.username, true);
	module.eventEmitter.emit('users:updated');
	await load(module);
	return { status: 'succeeded', recoveryCodes };
};

const disable = async (config, socket, module) => {
	const user = findAutheliaUser(await readAutheliaUsers(module), socket.username);
	if (!config?.password || !bcrypt.compareSync(String(config.password), String(user.password || ''))) {
		throw new Error('Password is incorrect.');
	}

	await setEnabled(module, socket.username, false);
	await twoFactorUtils.removeRecoveryCodes(socket.username);
	try {
		await twoFactorUtils.deleteSecret(socket.username);
	} catch (error) {
		log.error(`Could not remove the authenticator app of ${socket.username}:`, error);
	}
	module.eventEmitter.emit('users:updated');
	await load(module);
	return { status: 'succeeded' };
};

const regenerateRecoveryCodes = async (config, socket, module) => {
	if (!await isEnabled(module, socket.username)) {
		throw new Error('Two-factor authentication is off.');
	}

	let secret = null;
	try {
		secret = await twoFactorUtils.readSecret(socket.username);
	} catch (error) {
		log.error(`Could not read the authenticator app of ${socket.username}:`, error);
		throw new Error(UNAVAILABLE);
	}

	if (!secret || !isValidCode(config?.code, secret)) {
		throw new Error(INVALID_CODE);
	}

	const recoveryCodes = await twoFactorUtils.createRecoveryCodes(socket.username);
	await load(module);
	module.eventEmitter.emit('users:updated');
	return { status: 'succeeded', recoveryCodes };
};

const forget = async (module, username) => {
	pendingSecrets.delete(keyOf(username));
	try {
		await twoFactorUtils.removeRecoveryCodes(username);
		await load(module);
		await twoFactorUtils.deleteSecret(username);
	} catch (error) {}
};

const register = (module) => {
	module.declareState({
		twoFactor: {
			event: 'user:two-factor',
			audience: 'authenticated',
			perSocket: true,
			project: (summary, tier, socket) => {
				return (summary?.[keyOf(socket.username)] || null);
			}
		}
	});

	load(module);

	module.eventEmitter
		.on('host:storage:prepared', () => {
			load(module);
		})
		.on('user:deleted', ({ username } = {}) => {
			forget(module, username);
		});
};

export default {
	name: 'two_factor',
	register,
	commands: {
		'user:two-factor:begin': { audience: 'authenticated', handler: begin },
		'user:two-factor:change': { audience: 'authenticated', handler: change },
		'user:two-factor:confirm': { audience: 'authenticated', handler: confirm },
		'user:two-factor:disable': { audience: 'authenticated', handler: disable },
		'user:two-factor:recovery-codes': { audience: 'authenticated', handler: regenerateRecoveryCodes }
	}
};

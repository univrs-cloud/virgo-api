import pty from 'node-pty';
import linuxSysUser from 'linux-sys-user';
import * as proxyCredentialUtils from '../../utils/proxy_credential.js';
import * as privateAddressUtils from '../../utils/private_address.js';
import * as ownerUtils from '../../utils/owner.js';
import { createLog } from '../../utils/log.js';

const log = createLog('host:terminal');

const linuxUser = linuxSysUser.promise();
const OUTPUT_IDLE_MS = 10;
const OUTPUT_MAX_WAIT_MS = 50;
const DEFAULT_COLS = 80;
const DEFAULT_ROWS = 24;
const MAX_SIZE = 1000;

const activeSessions = new WeakMap();

const isFleetSocket = (socket) => {
	return (privateAddressUtils.isLoopbackAddress(socket.conn?.remoteAddress) && proxyCredentialUtils.matches(socket.handshake.auth?.secret));
};

const hasShell = (account) => {
	return (Boolean(account?.shell) && !account.shell.toLowerCase().includes('nologin'));
};

const findAccount = async (socket) => {
	const accounts = (await linuxUser.getUsers()).filter((account) => { return account.uid >= ownerUtils.OWNER_UID && account.uid <= 10000; });
	if (isFleetSocket(socket)) {
		return accounts.find((account) => { return account.uid === ownerUtils.OWNER_UID; });
	}

	const username = String(socket.username ?? '').toLowerCase();
	return accounts.find((account) => { return account.username.toLowerCase() === username; });
};

const toSize = (value, fallback) => {
	const size = Math.floor(Number(value));
	return (Number.isFinite(size) && size > 0 ? Math.min(size, MAX_SIZE) : fallback);
};

const cleanupSession = (socket) => {
	const session = activeSessions.get(socket);
	if (!session) {
		return;
	}

	activeSessions.delete(socket);
	socket.off('host:terminal:input', session.inputHandler);
	socket.off('host:terminal:resize', session.resizeHandler);
	socket.off('host:terminal:disconnect', session.disconnectHandler);
	session.flushOutput();
	session.dataListener.dispose();
	session.exitListener.dispose();
	try {
		session.terminal.kill();
	} catch (error) {}
	socket.emit('host:terminal:disconnected');
};

const terminalConnect = async (socket, config) => {
	try {
		cleanupSession(socket);

		const account = await findAccount(socket);
		if (!account) {
			socket.emit('host:terminal:error', 'There is no account on this node to open the terminal with.');
			return;
		}
		if (!hasShell(account)) {
			socket.emit('host:terminal:error', `The account ${account.username} has no shell access, so it cannot open a terminal. Sign in with an account that has shell access.`);
			return;
		}

		const terminal = pty.spawn('/usr/sbin/runuser', ['-l', account.username], {
			name: 'xterm-256color',
			cols: toSize(config?.cols, DEFAULT_COLS),
			rows: toSize(config?.rows, DEFAULT_ROWS),
			cwd: '/',
			env: { TERM: 'xterm-256color', LANG: (process.env.LANG || 'C.UTF-8') }
		});

		let pendingOutput = '';
		let idleTimer = null;
		let maxWaitTimer = null;
		const flushOutput = () => {
			clearTimeout(idleTimer);
			clearTimeout(maxWaitTimer);
			idleTimer = null;
			maxWaitTimer = null;
			if (pendingOutput === '') {
				return;
			}

			socket.emit('host:terminal:output', pendingOutput);
			pendingOutput = '';
		};
		const dataListener = terminal.onData((data) => {
			pendingOutput += data;
			clearTimeout(idleTimer);
			idleTimer = setTimeout(flushOutput, OUTPUT_IDLE_MS);
			if (!maxWaitTimer) {
				maxWaitTimer = setTimeout(flushOutput, OUTPUT_MAX_WAIT_MS);
			}
		});
		const exitListener = terminal.onExit(() => {
			if (activeSessions.get(socket)?.terminal === terminal) {
				cleanupSession(socket);
			}
		});
		const inputHandler = (data) => {
			if (typeof data === 'string') {
				terminal.write(data);
			}
		};
		const resizeHandler = (size) => {
			try {
				terminal.resize(toSize(size?.cols, terminal.cols), toSize(size?.rows, terminal.rows));
			} catch (error) {}
		};
		const disconnectHandler = () => {
			cleanupSession(socket);
		};

		activeSessions.set(socket, { terminal, dataListener, exitListener, flushOutput, inputHandler, resizeHandler, disconnectHandler });
		socket.on('host:terminal:input', inputHandler);
		socket.on('host:terminal:resize', resizeHandler);
		socket.on('host:terminal:disconnect', disconnectHandler);
		socket.emit('host:terminal:connected', { username: account.username });
	} catch (error) {
		log.error('Failed to open the terminal:', error);
		cleanupSession(socket);
		socket.emit('host:terminal:error', 'The terminal could not be opened. Please try again.');
	}
};

export default {
	name: 'terminal',
	onTierChange: (socket) => {
		if (!socket.isAuthenticated || !socket.isAdmin) {
			cleanupSession(socket);
		}
	},
	onDisconnect: (socket) => {
		cleanupSession(socket);
	},
	commands: {
		'host:terminal:connect': {
			handler: (config, socket) => { return terminalConnect(socket, config); }
		}
	}
};

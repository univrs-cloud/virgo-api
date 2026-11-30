import { execa } from 'execa';
import { createLog } from '../../utils/log.js';

const log = createLog('host:service_logs');

const OUTPUT_IDLE_MS = 10;
const OUTPUT_MAX_WAIT_MS = 250;
const PAGE_LINES = 200;
const CURSOR_PATTERN = /^-- cursor: (.+)$/m;

// Track active log sessions per socket to clean up listeners
const activeSessions = new WeakMap();

const cleanupSession = (socket) => {
	const session = activeSessions.get(socket);
	if (!session) {
		return;
	}

	socket.off('host:service:logs:disconnect', session.disconnectHandler);
	socket.off('disconnect', session.socketDisconnectHandler);
	session.process?.kill();
	session.flushOutput();
	activeSessions.delete(socket);
	socket.emit('host:service:logs:disconnected');
};

const readCursor = (output) => {
	return (String(output || '').match(CURSOR_PATTERN)?.[1] || null);
};

const groupEntries = (output) => {
	const entries = [];
	for (const line of String(output || '').split('\n')) {
		if (!line || CURSOR_PATTERN.test(line)) {
			continue;
		}

		if (/^\s/.test(line) && entries.length > 0) {
			entries[entries.length - 1].push(line);
			continue;
		}

		entries.push([line]);
	}
	return entries;
};

const serviceLogsConnect = async (socket, serviceName) => {
	try {
		cleanupSession(socket);

		const disconnectHandler = () => {
			cleanupSession(socket);
		};
		const socketDisconnectHandler = () => {
			cleanupSession(socket);
		};

		let pendingLines = [];
		let idleTimer = null;
		let maxWaitTimer = null;
		const flushOutput = () => {
			clearTimeout(idleTimer);
			clearTimeout(maxWaitTimer);
			idleTimer = null;
			maxWaitTimer = null;
			if (pendingLines.length === 0) {
				return;
			}

			socket.emit('host:service:logs:output', pendingLines);
			pendingLines = [];
		};
		const scheduleFlush = () => {
			clearTimeout(idleTimer);
			idleTimer = setTimeout(flushOutput, OUTPUT_IDLE_MS);
			if (!maxWaitTimer) {
				maxWaitTimer = setTimeout(flushOutput, OUTPUT_MAX_WAIT_MS);
			}
		};

		const session = {
			process: null,
			serviceName,
			oldestCursor: null,
			disconnectHandler,
			socketDisconnectHandler,
			flushOutput
		};
		activeSessions.set(socket, session);
		socket.on('host:service:logs:disconnect', disconnectHandler);
		socket.on('disconnect', socketDisconnectHandler);

		const firstPage = await execa('journalctl', ['-u', serviceName, '-r', '-n', String(PAGE_LINES), '--show-cursor', '-q', '--output=cat'], {
			reject: false
		});
		if (activeSessions.get(socket) !== session) {
			return;
		}

		session.oldestCursor = readCursor(firstPage.stdout);
		const followArgs = (session.oldestCursor ? ['--cursor', session.oldestCursor] : ['-n', String(PAGE_LINES)]);
		const journalProcess = execa('journalctl', ['-u', serviceName, '-f', ...followArgs, '--output=short-precise'], {
			reject: false
		});
		session.process = journalProcess;

		let buffer = '';
		const emitLines = (chunk) => {
			buffer += chunk.toString('utf8');
			const lines = buffer.split('\n');
			buffer = lines.pop();
			if (lines.length === 0) {
				return;
			}

			pendingLines.push(...lines);
			scheduleFlush();
		};

		journalProcess.stdout.on('data', emitLines);
		journalProcess.stderr.on('data', emitLines);
		journalProcess.then(() => { cleanupSession(socket); }, () => { cleanupSession(socket); });

		socket.emit('host:service:logs:connected');
	} catch (error) {
		cleanupSession(socket);
		log.error('Failed to start service logs stream:', error);
		socket.emit('host:service:logs:error', 'Failed to start service logs stream.');
	}
};

const serviceLogsEarlier = async (socket) => {
	const session = activeSessions.get(socket);
	if (!session?.oldestCursor) {
		return { lines: [], isComplete: true };
	}

	try {
		const page = await execa('journalctl', ['-u', session.serviceName, '--after-cursor', session.oldestCursor, '-r', '-n', String(PAGE_LINES), '--show-cursor', '-q', '--output=short-precise'], {
			reject: false
		});
		if (activeSessions.get(socket) !== session) {
			return { lines: [], isComplete: true };
		}

		const entries = groupEntries(page.stdout);
		session.oldestCursor = (entries.length < PAGE_LINES ? null : readCursor(page.stdout));
		return { lines: entries.reverse().flat(), isComplete: !session.oldestCursor };
	} catch (error) {
		log.error('Failed to read earlier service logs:', error);
		return { status: 'failed', message: 'Could not load earlier lines.' };
	}
};

export default {
	name: 'service_logs',
	commands: {
		'host:service:logs:connect': {
			handler: (serviceName, socket) => { return serviceLogsConnect(socket, serviceName); }
		},
		'host:service:logs:earlier': {
			handler: (data, socket) => { return serviceLogsEarlier(socket); }
		}
	}
};

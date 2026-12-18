import fs from 'fs';
import path from 'path';
import { Server } from 'socket.io';
import { folderPath } from './controllers/static.js';
import * as readinessUtils from './utils/readiness.js';
import * as trustedProxyUtils from './utils/trusted_proxy.js';
import * as privateAddressUtils from './utils/private_address.js';

let io = null;

const isSameOrigin = (request) => {
	const origin = request?.headers?.origin;
	if (!origin) {
		return true;
	}

	const forwarded = (trustedProxyUtils.isFromTrustedProxy(request.socket?.remoteAddress) ? request.headers['x-forwarded-host'] : undefined);
	const host = (forwarded || request.headers.host || '').split(',')[0].trim();
	if (!host) {
		return false;
	}

	try {
		return new URL(origin).host === host;
	} catch (error) {
		return false;
	}
};

const isAsset = (request) => {
	return (request.method === 'GET' && String(request.url || '').startsWith('/assets/'));
};

const isPage = (request) => {
	return (request.method === 'GET' && Boolean(request.headers.accept?.includes('text/html')));
};

const gateStarting = (server) => {
	const wrap = (event, deny) => {
		const listeners = server.listeners(event).slice();
		server.removeAllListeners(event);
		server.on(event, async (request, ...rest) => {
			if (!privateAddressUtils.isLoopbackAddress(request.socket?.remoteAddress) && !isAsset(request) && await readinessUtils.isStarting()) {
				deny(request, ...rest);
				return;
			}

			listeners.forEach((listener) => { listener.call(server, request, ...rest); });
		});
	};

	wrap('request', async (request, response) => {
		if (isPage(request)) {
			try {
				const html = await fs.promises.readFile(path.join(folderPath, 'index.html'), 'utf8');
				response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
				response.end(html);
				return;
			} catch (error) {}
		}

		response.writeHead(503, { 'content-type': 'application/json' });
		response.end(JSON.stringify({ message: 'Starting' }));
	});
	wrap('upgrade', (request, socket) => {
		socket.destroy();
	});
};

const initializeSocket = (server) => {
	if (io) {
		throw new Error('Socket.IO already initialized');
	}
	
	io = new Server(server, {
		path: '/api',
		allowRequest: (request, callback) => { callback(null, isSameOrigin(request)); }
	});
	gateStarting(server);

	return io;
};

const getIO = () => {
	if (!io) {
		throw new Error('Socket.IO not initialized. Call initializeSocket first.');
	}
	return io;
};

export {
	initializeSocket,
	getIO
};

#!/usr/bin/env node

import config from './config.js';
import DataService from './src/database/data_service.js';
import { createApp, createAcmeApp } from './src/app.js';
import { createServer, createAcmeServer } from './src/server.js';
import * as socket from './src/socket.js';
import modules from './src/modules/index.js';
import eventEmitter from './src/utils/event_emitter.js';
import * as webrtcProxyUtils from './src/utils/webrtc_proxy.js';

async function main() {
	const app = createApp();
	const server = createServer(app);
	socket.initializeSocket(server);
	const acmeApp = createAcmeApp();
	const acmeServer = createAcmeServer(acmeApp);
	await DataService.initialize();
	await modules();

	server.listen(config.server.port, config.server.host, () => {
		console.log(`Server started at https://${config.server.host}:${config.server.port}`);
	});
	acmeServer.listen(config.acme.port, config.acme.host, () => {
		console.log(`ACME server started at http://${config.acme.host}:${config.acme.port}/acme`);
	});
}

const SHUTDOWN_GRACE_MS = 500;

let stopping = false;
const stop = async () => {
	if (stopping) {
		return;
	}
	stopping = true;
	webrtcProxyUtils.shutdown();
	const pending = [];
	eventEmitter.emit('api:shutdown', pending);
	await Promise.allSettled([...pending, new Promise((resolve) => { setTimeout(resolve, SHUTDOWN_GRACE_MS); })]);
	process.exit(0);
};

process.on('SIGTERM', stop);
process.on('SIGINT', stop);
process.on('SIGHUP', stop);

main().catch((error) => {
	console.error('Failed to start server:', error);
	process.exit(1);
});

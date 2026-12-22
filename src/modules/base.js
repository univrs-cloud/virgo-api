import fs from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { randomUUID } from 'crypto';
import { Queue, Worker } from 'bullmq';
import config from '../../config.js';
import * as socket from '../socket.js';
import * as queues from '../queues.js';
import eventEmitter from '../utils/event_emitter.js';
import Poller from '../utils/poller.js';
import * as stateDigestUtils from '../utils/state_digest.js';
import * as setupStateUtils from '../utils/setup_state.js';
import * as trustedProxyUtils from '../utils/trusted_proxy.js';
import * as autheliaUtils from '../utils/authelia.js';
import * as sessionsUtils from '../utils/sessions.js';
import * as nlpUtils from '../utils/nlp.js';
import * as proxyCredentialUtils from '../utils/proxy_credential.js';
import * as privateAddressUtils from '../utils/private_address.js';
import { createLog } from '../utils/log.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// How long a socket goes on trusting the identity it resolved before checking it again.
const IDENTITY_TTL = 30000;
// What a socket is told before anyone knows who is holding it: the answers the shell reads to decide
// which app to build — including the login screen it builds for a stranger, and the maintenance screen
// that replaces it while the node is updating, rebooting or shutting down, which is everybody's
// business. Everything else waits until the node knows the socket belongs to somebody, or to somewhere
// it lets in unasked.
const PUBLIC_EVENTS = ['role', 'user:role', 'host:setupCompleted', 'host:update', 'host:reboot', 'host:shutdown'];

const isVisible = (socket, event) => {
	return (PUBLIC_EVENTS.includes(event) || socket.isAuthenticated || socket.isLocal);
};

const AUDIENCES = new Map([
	['any', () => { return true; }],
	['local', (socket) => { return socket.isLocal; }],
	['authenticated', (socket) => { return socket.isAuthenticated; }],
	['admin', (socket) => { return socket.isAuthenticated && socket.isAdmin; }]
]);

const tierOf = (socket) => {
	if (socket.isAuthenticated && socket.isAdmin) {
		return 'admin';
	}
	if (socket.isAuthenticated) {
		return 'user';
	}
	if (socket.isLocal) {
		return 'local';
	}

	return 'stranger';
};

/** The client, as opposed to whatever forwarded it. The last hop a trusted proxy recorded is the one
 * it accepted the connection from; anything to the left of that the client wrote itself. */
const clientAddress = (socket) => {
	const forwarded = (trustedProxyUtils.isFromTrustedProxy(socket.conn?.remoteAddress) ? socket.handshake.headers['x-forwarded-for'] : undefined);
	const hops = (forwarded || '').split(',').map((hop) => { return hop.trim(); }).filter(Boolean);
	return (hops.length > 0 ? hops[hops.length - 1] : socket.conn?.remoteAddress);
};

const failureMessageOf = (error) => {
	if (error.err?.toLowerCase().includes('toomanyrequests')) {
		return 'The download server is busy. Wait a minute and try again.';
	}

	return 'Something went wrong with the app. Try again.';
};

class BaseModule {
	#name;
	#log;
	#io;
	#nsp;
	#eventEmitter;
	#state = {};
	#digests = new Map();
	#queue;
	#worker;
	#scheduledQueue;
	#scheduledWorker;
	#parallelQueue;
	#parallelWorker;
	#snapshotsQueue;
	#snapshotsWorker;
	#plugins = [];
	#stateDeclarations = new Map();
	#pollers = [];

	constructor(name) {
		this.#name = name;
		this.#log = createLog(name);
		this.#io = socket.getIO();
		this.#nsp = this.#io.of(`/${this.#name}`);
		// Namespace-wide sends are delivered socket by socket, so they pass through the same wrapper as
		// everything else: the adapter would carry them past the only place that knows who is listening.
		this.#nsp.emit = (event, ...args) => {
			for (const socket of this.#nsp.sockets.values()) {
				socket.emit(event, ...args);
			}
			return true;
		};
		this.#eventEmitter = eventEmitter;

		this.#setupMiddleware();
		this.#setupConnectionHandlers();
		this.#setupQueues();

		setImmediate(() => {
			this.#loadPlugins();
		});
	}

	get nsp() {
		return this.#nsp;
	}

	get eventEmitter() {
		return this.#eventEmitter;
	}

	get nlp() {
		return nlpUtils;
	}

	getPlugins() {
		return this.#plugins;
	}

	getPlugin(name) {
		return this.#plugins.find((plugin) => { return plugin.name === name; });
	}

	tierOf(socket) {
		return tierOf(socket);
	}

	matches(socket, audience = 'any') {
		const predicate = AUDIENCES.get(audience);
		if (!predicate) {
			throw new Error(`[${this.#name}] Unknown audience: ${audience}`);
		}

		return predicate(socket);
	}

	hasAudience(audience = 'any') {
		for (const socket of this.#nsp.sockets.values()) {
			if (this.matches(socket, audience)) {
				return true;
			}
		}
		return false;
	}

	/**
	 * Broadcast only when the payload differs from the one last sent for this event, so a poll that
	 * finds nothing new costs nothing on the wire. State is still written unconditionally, so
	 * onConnection replays keep late joiners correct regardless of what was suppressed.
	 * @param {string} event - The event name, also the digest key unless `key` is given
	 * @param {*} payload - The payload to emit
	 * @param {object} [options]
	 * @param {string} [options.key] - Digest key, for events emitted from more than one payload shape
	 * @param {Function} [options.normalize] - Projection applied before digesting only, to drop volatile fields
	 * @param {Function} [options.filter] - Per-socket predicate; omit to broadcast to the namespace
	 * @param {boolean} [options.sortArrays] - Digest arrays as sets, for sources that return them reordered
	 * @returns {boolean} - Whether the payload changed and was emitted
	 */
	emitChanged(event, payload, { key = event, normalize, filter, audience, sortArrays } = {}) {
		const next = stateDigestUtils.digest(normalize ? normalize(payload) : payload, { sortArrays });
		if (this.#digests.get(key) === next) {
			return false;
		}

		this.#digests.set(key, next);
		const allowed = filter ?? (audience ? (socket) => { return this.matches(socket, audience); } : null);
		for (const socket of this.#nsp.sockets.values()) {
			if ((!allowed || allowed(socket)) && socket.emit(event, payload)) {
				this.#rememberDelivered(socket, event, next);
			}
		}
		return true;
	}

	emitTo(audience, event, payload) {
		for (const socket of this.#nsp.sockets.values()) {
			if (this.matches(socket, audience)) {
				socket.emit(event, payload);
			}
		}
	}

	getState(key) {
		return structuredClone(this.#state[key]);
	}

	setState(key, state) {
		this.#state[key] = state;
	}

	mergeState(key, patch) {
		this.#state[key] = { ...(this.#state[key] ?? {}), ...patch };
	}

	declareState(declarations) {
		for (const [key, declaration] of Object.entries(declarations)) {
			this.#stateDeclarations.set(key, declaration);
		}
	}

	emitState(key) {
		const declaration = this.#stateDeclarations.get(key);
		if (!declaration) {
			throw new Error(`[${this.#name}] Undeclared state: ${key}`);
		}

		const value = this.getState(key);
		if (!this.#isSendable(declaration, value)) {
			return;
		}

		const projections = new Map();
		for (const socket of this.#nsp.sockets.values()) {
			if (!this.matches(socket, declaration.audience ?? 'any')) {
				continue;
			}

			const { payload, digested } = this.#projectionFor(declaration, value, socket, projections);
			this.#deliver(socket, declaration.event, payload, digested, declaration.gated ?? false);
		}
	}

	replayState(socket) {
		for (const [key, declaration] of this.#stateDeclarations) {
			const value = this.getState(key);
			if (!this.matches(socket, declaration.audience ?? 'any') || !this.#isSendable(declaration, value)) {
				continue;
			}

			const { payload, digested } = this.#projectionFor(declaration, value, socket, new Map());
			this.#deliver(socket, declaration.event, payload, digested, true);
		}
	}

	registerPoller(run, interval, { audience = 'any', name, keepAlive, aligned } = {}) {
		const poller = new Poller(this, run, interval, { audience, name, keepAlive, aligned });
		this.#pollers.push(poller);
		return poller;
	}

	getPoller(name) {
		return this.#pollers.find((poller) => { return poller.name === name; });
	}

	async addJob(name, data, { parallel = false } = {}) {
		try {
			const queue = (parallel && this.#parallelQueue ? this.#parallelQueue : this.#queue);
			return await queue.add(name, data, { jobId: randomUUID() });
		} catch (error) {
			this.#log.error(`Error starting job:`, error);
			return null;
		}
	}

	async addJobSchedule(name, pattern, { snapshots = false } = {}) {
		try {
			const queue = (snapshots && this.#snapshotsQueue ? this.#snapshotsQueue : this.#scheduledQueue);
			await queue.upsertJobScheduler(
				name,
				pattern,
				{ name: name }
			);
		} catch (error) {
			this.#log.error(`Error starting job:`, error);
		}
	}

	async updateJobProgress(job, message, progress = {}) {
		try {
			const state = await job.getState();
			await job.updateProgress({ state, message, progress });
		} catch (error) {
			this.#log.error(`Failed to update job progress:`, error);
		}
	}

	toArray(value) {
		return Array.isArray(value) ? value : [];
	}

	#isSendable(declaration, value) {
		const when = declaration.when ?? ((current) => { return current !== undefined; });
		return when(value);
	}

	#projectionFor(declaration, value, socket, projections) {
		const tier = tierOf(socket);
		if (declaration.perSocket || declaration.project?.length >= 3) {
			const payload = declaration.project(value, tier, socket);
			return { payload, digested: this.#digestOf(payload, declaration) };
		}

		const cacheKey = (declaration.project ? tier : 'shared');
		if (!projections.has(cacheKey)) {
			const payload = (declaration.project ? declaration.project(value, tier, socket) : value);
			projections.set(cacheKey, { payload, digested: this.#digestOf(payload, declaration) });
		}

		return projections.get(cacheKey);
	}

	#digestOf(payload, { normalize, sortArrays } = {}) {
		return stateDigestUtils.digest(normalize ? normalize(payload) : payload, { sortArrays });
	}

	#rememberDelivered(socket, event, digested) {
		if (!socket.data.delivered) {
			socket.data.delivered = new Map();
		}
		socket.data.delivered.set(event, digested);
	}

	#deliver(socket, event, payload, digested, gated) {
		if (gated && socket.data.delivered?.get(event) === digested) {
			return false;
		}

		if (!socket.emit(event, payload)) {
			return false;
		}

		this.#rememberDelivered(socket, event, digested);
		return true;
	}

	#setupMiddleware() {
		this.#nsp.use(async (socket, next) => {
			const cookie = socket.handshake.headers.cookie;
			const fqdn = socket.handshake.headers['x-forwarded-host'] ?? socket.handshake.headers.host;
			// The account the fleet's proxy is acting for, which it states when it opens the connection —
			// believed only when it proves to be that proxy. Loopback alone would not do it: a container
			// run on the host's network shares this address, and one of the apps in the catalogue is.
			const vouched = () => {
				if (!privateAddressUtils.isLoopbackAddress(socket.conn?.remoteAddress) || !proxyCredentialUtils.matches(socket.handshake.auth?.secret)) {
					return {};
				}

				const username = socket.handshake.auth?.['remote-user'];
				const groups = socket.handshake.auth?.['remote-groups'];
				return {
					isAuthenticated: (username !== undefined),
					isAdmin: (username !== undefined && Array.isArray(groups) && groups.includes(autheliaUtils.ADMIN_GROUP)),
					username
				};
			};

			// One question answers both: who is holding this socket, and whether the network it came from
			// is let in without anybody holding it. Setup is not asked at all — an appliance being set up
			// answers on an address and a port of its own, with nothing installed to ask and nothing yet
			// to keep from anyone; the elevation below covers it, and ends when setup does.
			const address = clientAddress(socket);
			const resolve = async () => {
				if (!setupStateUtils.isCompleted()) {
					return undefined;
				}

				// A socket the proxy vouched for never came from a browser and carries no session for
				// Authelia to weigh: the fleet authenticated whoever is acting, on its own side, and opened
				// this connection on their behalf. Asking again would answer about nobody.
				const proxied = vouched();
				if (proxied.isAuthenticated) {
					return { ...proxied, isLocal: true };
				}

				try {
					const { isAllowed, identity } = await autheliaUtils.authorize({ fqdn, clientAddress: address, cookie });
					return (identity ? { ...identity, isAuthenticated: true, isLocal: isAllowed } : { isLocal: isAllowed });
				} catch (error) {
					// A node that cannot ask has nobody signed in rather than everybody, and only the
					// premises to fall back on.
					return { isLocal: privateAddressUtils.isPrivateAddress(address) };
				}
			};

			let account = await resolve();
			if (account?.isAuthenticated && !vouched().isAuthenticated) {
				try {
					const sessionId = autheliaUtils.getSessionId({ cookie });
					socket.data.sessionHash = sessionsUtils.hashOf(sessionId);
					sessionsUtils.touch({ sessionId, ipAddress: address, userAgent: socket.handshake.headers['user-agent'] }).catch(() => {});
				} catch (error) {}
			}
			// A session ends on the node's clock, not this connection's, and a socket outlives both. So
			// the answer is renewed as the socket is used: a read past its age starts the next check and
			// keeps going with what it has, since nothing here can wait.
			let resolvedAt = Date.now();
			const tierFrom = (current) => {
				if (!setupStateUtils.isCompleted()) {
					return 'admin';
				}
				if (current?.isAuthenticated && current?.isAdmin) {
					return 'admin';
				}
				if (current?.isAuthenticated) {
					return 'user';
				}
				if (current?.isLocal) {
					return 'local';
				}

				return 'stranger';
			};
			const renew = () => {
				if ((Date.now() - resolvedAt) < IDENTITY_TTL) {
					return;
				}

				resolvedAt = Date.now();
				const previous = tierFrom(account);
				resolve().then((current) => {
					account = current;
					if (tierFrom(current) !== previous) {
						socket.data.onTierChange?.();
					}
				}).catch(() => {});
			};

			socket.data.renewIdentity = () => {
				resolvedAt = 0;
				renew();
			};

			// First-run setup has no account to authenticate against, so the wizard's sockets act as an
			// admin. Resolved on every read rather than frozen at connect, so sockets opened during setup
			// lose the elevation the moment it completes instead of keeping it for their whole lifetime.
			Object.defineProperty(socket, 'isAuthenticated', {
				get: () => { renew(); return account?.isAuthenticated || !setupStateUtils.isCompleted(); },
				configurable: true
			});
			Object.defineProperty(socket, 'isAdmin', {
				get: () => { renew(); return account?.isAdmin || !setupStateUtils.isCompleted(); },
				configurable: true
			});
			Object.defineProperty(socket, 'isLocal', {
				get: () => { renew(); return account?.isLocal || !setupStateUtils.isCompleted(); },
				configurable: true
			});
			Object.defineProperty(socket, 'username', {
				get: () => { renew(); return (account?.isAuthenticated ? account.username : (setupStateUtils.isCompleted() ? 'guest' : 'setup')); },
				configurable: true
			});
			next();
		});
	}

	#setupConnectionHandlers() {
		this.#nsp.on('connection', (socket) => {
			// The one place what a socket may hear is decided. Modules emit as they always have; a socket
			// belonging to nobody, from a network the node does not let in unasked, is simply not told.
			const emit = socket.emit.bind(socket);
			socket.emit = (event, ...args) => {
				return (isVisible(socket, event) ? emit(event, ...args) : false);
			};

			socket.data.onTierChange = () => {
				this.#pollers.forEach((poller) => { poller.start(); });
				this.replayState(socket);
				if (typeof this.onTierChange === 'function') {
					this.onTierChange(socket);
				}
				this.#plugins.forEach((plugin) => {
					if (typeof plugin.onTierChange === 'function') {
						plugin.onTierChange(socket, this);
					}
				});
			};

			sessionsUtils.track(socket);
			this.#pollers.forEach((poller) => { poller.start(); });
			this.replayState(socket);
			if (typeof this.onConnection === 'function') {
				this.onConnection(socket);
			}
			this.#plugins.forEach((plugin) => {
				this.#bindCommands(socket, plugin);
				if (typeof plugin.onConnection === 'function') {
					plugin.onConnection(socket, this);
				}
			});
			
			socket.on('disconnect', () => {
				if (typeof this.onDisconnect === 'function') {
					this.onDisconnect(socket);
				}
				this.#plugins.forEach((plugin) => {
					if (typeof plugin.onDisconnect === 'function') {
						plugin.onDisconnect(socket, this);
					}
				});
			});
		});
	}

	#bindCommands(socket, plugin) {
		for (const [event, command] of Object.entries(plugin.commands ?? {})) {
			socket.on(event, async (...args) => {
				const ack = (typeof args[args.length - 1] === 'function' ? args.pop() : () => {});
				const config = args[0];
				const isAllowed = (command.authorize ? command.authorize(socket, config) : this.matches(socket, command.audience ?? 'admin'));
				if (!isAllowed) {
					ack({ status: 'failed', message: 'Unauthorized' });
					return;
				}

				try {
					if (command.job) {
						const parallel = (typeof command.parallel === 'function' ? command.parallel(config) : command.parallel === true);
						const job = await this.addJob(command.job, { config, username: socket.username }, { parallel });
						ack(job ? { status: 'succeeded' } : { status: 'failed', message: 'Could not start job' });
						return;
					}

					ack(await command.handler(config, socket, this));
				} catch (error) {
					ack({ status: 'failed', message: error.message });
				}
			});
		}
	}

	async #processJob(job) {
		for (const plugin of this.#plugins) {
			if (plugin.jobs && typeof plugin.jobs[job.name] === 'function') {
				try {
					return await plugin.jobs[job.name](job, this);
				} catch (error) {
					if (error && !error.message) {
						error.message = failureMessageOf(error);
					}
					throw error;
				}
			}
		}
		throw new Error(`[${this.#name}] Unhandled job: ${job.name}`);
	}

	#wireWorkerEvents(worker) {
		worker.on('completed', async (job, result) => {
			if (job) {
				await this.updateJobProgress(job, result);
			}
		});
		worker.on('failed', async (job, error) => {
			this.#log.error(`Job ${job?.name} failed:`, error);
			if (job) {
				await this.updateJobProgress(job, ``);
			}
		});
		worker.on('error', (error) => {
			this.#log.error(error);
		});
	}

	#setupQueues() {
		const connection = {
			host: config.redis.host,
			port: config.redis.port
		};
		const defaultJobOptions = {
			removeOnComplete: 100,
			removeOnFail: 100
		};

		const queueName = queues.getQueueName(this.#name);
		this.#queue = new Queue(queueName, {
			connection,
			defaultJobOptions
		});
		this.#worker = new Worker(
			queueName,
			async (job) => {
				return await this.#processJob(job);
			},
			{ connection }
		);
		this.#wireWorkerEvents(this.#worker);

		const scheduledName = queues.getScheduledQueueName(this.#name);
		this.#scheduledQueue = new Queue(scheduledName, {
			connection,
			defaultJobOptions
		});
		this.#scheduledWorker = new Worker(
			scheduledName,
			async (job) => {
				return await this.#processJob(job);
			},
			{ connection }
		);
		this.#wireWorkerEvents(this.#scheduledWorker);

		const parallelConcurrency = queues.getParallelConcurrency(this.#name);
		if (parallelConcurrency > 0) {
			const parallelName = queues.getParallelQueueName(this.#name);
			this.#parallelQueue = new Queue(parallelName, {
				connection,
				defaultJobOptions
			});
			this.#parallelWorker = new Worker(
				parallelName,
				async (job) => {
					return await this.#processJob(job);
				},
				{ connection, concurrency: parallelConcurrency }
			);
			this.#wireWorkerEvents(this.#parallelWorker);
		}

		if (queues.hasSnapshotsQueue(this.#name)) {
			const snapshotsName = queues.getSnapshotsQueueName(this.#name);
			this.#snapshotsQueue = new Queue(snapshotsName, {
				connection,
				defaultJobOptions
			});
			this.#snapshotsWorker = new Worker(
				snapshotsName,
				async (job) => {
					return await this.#processJob(job);
				},
				{ connection }
			);
			this.#wireWorkerEvents(this.#snapshotsWorker);
		}
	}

	async #loadPlugins() {
		const pluginDir = path.join(__dirname, this.#name);
		const pluginFiles = fs.readdirSync(pluginDir)?.filter((file) => { return file.endsWith('.js') && file !== 'index.js'; });
		for (const file of pluginFiles) {
			try {
				const module = await import(pathToFileURL(path.join(pluginDir, file)).href);
				const plugin = module.default;
				if (!plugin || typeof plugin !== 'object') {
					this.#log.warn(`Invalid plugin in ${file}: not an object`);
					continue;
				}
				this.#plugins.push(plugin);
				if (typeof plugin.register === 'function') {
					plugin.register(this);
				}
				if (Array.isArray(plugin.pollers)) {
					plugin.pollers.forEach(({ run, interval, audience, name, keepAlive, aligned }) => {
						this.registerPoller(run, interval, { audience, name, keepAlive, aligned });
					});
				}
			} catch (error) {
				this.#log.error(`Failed to load plugin ${file}:`, error);
			}
		}
	}
}

export default BaseModule;

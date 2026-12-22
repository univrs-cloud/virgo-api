import { execa } from 'execa';
import * as nodeIdUtils from '../../utils/node_id.js';
import * as networkUtils from '../../utils/network.js';
import { createLog } from '../../utils/log.js';

const log = createLog('host:discovery');

const MIN_RESTART_DELAY_MS = 1000;
const MAX_RESTART_DELAY_MS = 60000;
const HEALTHY_AFTER_MS = 30000;
const SETTLE_MS = 3000;
const REFRESH_DELAY_MS = 5000;
const REFRESH_INTERVAL_MS = 5 * 60 * 1000;

let generation = 0;
let watcher = null;
let restartDelay = MIN_RESTART_DELAY_MS;
let onChange = null;
let refreshTimer = null;
let refreshRequested = false;
const peers = new Map();
const keyToId = new Map();
const lastSeen = new Map();

/** avahi-browse escapes `;` inside a field, so splitting on a bare separator would shift every
 * following index whenever a node's name contains one. */
const splitFields = (line) => {
	return line.split(/(?<!\\);/).map((field) => {
		return field.replace(/\\;/g, ';');
	});
};

/** The whole TXT set arrives as one field of space-separated quoted pairs. */
const parseTxt = (blob) => {
	const records = {};

	for (const [, entry] of String(blob || '').matchAll(/"([^"]*)"/g)) {
		const separator = entry.indexOf('=');

		if (separator > 0) {
			records[entry.slice(0, separator)] = entry.slice(separator + 1);
		}
	}

	return records;
};

/** A resolved record. `+` announces a service before it is resolved and carries no TXT, so it is the
 * `=` lines that actually populate the map; `-` carries no TXT either, which is why the interface,
 * protocol and service name are kept as a second key to find the entry to drop. */
const toPeer = (fields) => {
	const records = parseTxt(fields[9]);

	if (!records.id) {
		return null;
	}

	return {
		id: records.id,
		name: records.name || fields[3] || '',
		// Prefer the address explicitly published by the node. Fall back to Avahi's resolved address
		// so older nodes that don't publish the address TXT field continue to work.
		address: records.address || fields[7] || '',
		setupCompleted: records.setup === 'complete',
		virtualIp: records.virtualip || null,
		holdsVirtualIp: records.holds === '1',
		isVirtualIpMoving: records.moving === '1',
		cluster: records.cluster || null,
		version: records.version || null
	};
};

const isSamePeer = (first, second) => {
	if (!first || !second) {
		return false;
	}

	return [
		'id',
		'name',
		'address',
		'setupCompleted',
		'virtualIp',
		'holdsVirtualIp',
		'isVirtualIpMoving',
		'cluster',
		'version'
	].every((key) => {
		return first[key] === second[key];
	});
};

const serviceKey = (fields) => {
	return `${fields[1]}|${fields[2]}|${fields[3]}`;
};

const publish = () => {
	onChange?.();
};

/** Only IPv4 and only this node's peers. Returns whether anything actually changed, so a stream of
 * refreshes for an unchanged service does not turn into a stream of socket emissions. */
const applyLine = (line, selfId) => {
	const fields = splitFields(line);
	const [event] = fields;

	if (event !== '=' && event !== '-') {
		return false;
	}

	if (fields[2] !== 'IPv4') {
		return false;
	}

	const key = serviceKey(fields);

	if (event === '-') {
		const id = keyToId.get(key);

		keyToId.delete(key);
		lastSeen.delete(id);

		return id ? peers.delete(id) : false;
	}

	const peer = toPeer(fields);

	if (!peer || peer.id === selfId) {
		return false;
	}

	keyToId.set(key, peer.id);
	lastSeen.set(peer.id, generation);

	const previous = peers.get(peer.id);

	peers.set(peer.id, peer);

	return !isSamePeer(previous, peer);
};

/** Long-lived rather than polled: avahi already knows the moment a node appears or goes away, so
 * asking it repeatedly would be both slower and noisier than letting it tell us. Without `-t` the
 * browse never terminates, so the process is supervised and restarted with a backoff. */
const watch = async () => {
	let selfId = null;

	try {
		selfId = await nodeIdUtils.getNodeId();
	} catch (error) {
		log.warn(
			`Discovery is unavailable: ${error.shortMessage || error.message}`
		);
		return;
	}

	const process = execa('avahi-browse', ['-rp', networkUtils.MDNS_SERVICE_TYPE]);

	watcher = process;
	generation += 1;

	/** A restart must not be mistaken for an empty network. Clearing the peers here would publish a
	 * definite "nothing is out there", which makes the virtual IP field mandatory and, worse, lets
	 * `assertClaimable()` permit a claim it should refuse — the guard would fail open exactly while
	 * discovery is blind. So previous peers are kept, avahi's re-dump on start reconfirms them, and
	 * anything the new browse has not re-seen by the time it settles is dropped then. */
	const thisGeneration = generation;

	const settleTimer = setTimeout(() => {
		if (generation !== thisGeneration) {
			return;
		}

		let changed = false;

		for (const id of [...peers.keys()]) {
			if (lastSeen.get(id) !== thisGeneration) {
				peers.delete(id);
				lastSeen.delete(id);
				changed = true;
			}
		}

		for (const [key, id] of [...keyToId.entries()]) {
			if (!peers.has(id)) {
				keyToId.delete(key);
			}
		}

		if (changed) {
			publish();
		}
	}, SETTLE_MS);

	// A browse that stays up is a healthy one, so the backoff resets once it has clearly survived.
	const healthyTimer = setTimeout(() => {
		if (watcher === process) {
			restartDelay = MIN_RESTART_DELAY_MS;
		}
	}, HEALTHY_AFTER_MS);

	try {
		for await (const line of process) {
			try {
				if (applyLine(line, selfId)) {
					publish();
				}
			} catch (error) {
				log.warn(
					`Could not read a discovery record: ${error.message}`
				);
			}
		}
	} catch (error) {
		// avahi-browse exited unsuccessfully. The supervisor below will restart it.
	} finally {
		clearTimeout(healthyTimer);
		clearTimeout(settleTimer);

		if (watcher === process) {
			watcher = null;
		}

		const refreshed = refreshRequested;
		const delay = (refreshed ? 0 : restartDelay);

		refreshRequested = false;

		setTimeout(() => {
			if (!refreshed) {
				restartDelay = Math.min(
					delay * 2,
					MAX_RESTART_DELAY_MS
				);
			}

			watch();
		}, delay);
	}
};

const refresh = () => {
	if (!watcher) {
		return;
	}

	refreshRequested = true;
	watcher.kill();
};

const scheduleRefresh = () => {
	clearTimeout(refreshTimer);
	refreshTimer = setTimeout(refresh, REFRESH_DELAY_MS);
	refreshTimer.unref();
};

const discover = () => {
	return [...peers.values()];
};

const setVirtualIpMoving = (id, isVirtualIpMoving) => {
	const peer = peers.get(id);
	if (!peer || peer.isVirtualIpMoving === isVirtualIpMoving) {
		return;
	}

	peers.set(id, { ...peer, isVirtualIpMoving });
	publish();
};

const onConnection = (socket, module) => {
	// A late joiner has missed every change emitted before it connected, so replay the current list.
	if (socket.isAuthenticated && socket.isAdmin) {
		socket.emit('host:discovery', discover());
	}
};

const register = (module) => {
	onChange = () => {
		const list = discover();

		module.setState('discovery', list);
		module.eventEmitter.emit('host:discovery:updated', list);

		module.emitChanged('host:discovery', list, {
			sortArrays: true,
			filter: (socket) => {
				return socket.isAuthenticated && socket.isAdmin;
			}
		});
	};

	watch();
	setInterval(refresh, REFRESH_INTERVAL_MS).unref();

	module.eventEmitter
		.on('host:peer:updated', () => {
			scheduleRefresh();
		})
		.on('host:network:virtualIp:updated', () => {
			scheduleRefresh();
		})
		.on('host:peer:virtualIp:configure', () => {
			scheduleRefresh();
		})
		.on('host:peer:virtualIp:moving', (id, isActive) => {
			setVirtualIpMoving(id, isActive);
		});
};

export default {
	name: 'discovery',
	register,
	onConnection
};

export { discover };

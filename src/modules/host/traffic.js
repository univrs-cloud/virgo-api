import { execa } from 'execa';
import { getAddresses, getDefaultInterfaceName } from '../../utils/network.js';

const SNAPSHOT_MAX_AGE_MS = 5000;
const FIRST_MULTICAST_OCTET = 224;
const LOOPBACK_OCTET = 127;
const LINK_LOCAL = [169, 254];

let flowSnapshot = null;

const addressNumber = (address) => {
	const parts = String(address || '').split('.').map(Number);
	if (parts.length !== 4 || parts.some((part) => { return !Number.isInteger(part) || part < 0 || part > 255; })) {
		return null;
	}

	return (((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3]);
};

const subnetOf = (local, prefixlen) => {
	const value = addressNumber(local);
	if (value === null || !Number.isInteger(prefixlen)) {
		return null;
	}

	const mask = (prefixlen === 0 ? 0 : ((~0 << (32 - prefixlen)) >>> 0));
	return { network: (value & mask) >>> 0, broadcast: ((value & mask) | ~mask) >>> 0, mask };
};

const isInSubnet = (value, subnet) => {
	return ((value & subnet.mask) >>> 0) === subnet.network;
};

const readFlows = (output) => {
	const flows = [];
	for (const line of String(output || '').split('\n')) {
		const sources = [...line.matchAll(/\bsrc=(\S+)/g)].map((match) => { return match[1]; });
		const destinations = [...line.matchAll(/\bdst=(\S+)/g)].map((match) => { return match[1]; });
		const bytes = [...line.matchAll(/\bbytes=(\d+)/g)].map((match) => { return Number(match[1]); });
		const id = [...line.matchAll(/\bid=(\d+)/g)].at(-1)?.[1];
		if (sources.length < 2 || destinations.length < 2 || bytes.length < 2 || !id) {
			continue;
		}

		flows.push({
			id,
			source: sources[0],
			destination: destinations[0],
			replyDestination: destinations[1],
			sent: bytes[0],
			replied: bytes[1]
		});
	}
	return flows;
};

const readNetwork = async () => {
	const [interfaces, defaultInterface] = await Promise.all([getAddresses(), getDefaultInterfaceName()]);
	const ownAddresses = new Set();
	const ownSubnets = [];
	let localSubnet = null;
	for (const entry of interfaces) {
		for (const info of entry.addr_info || []) {
			if (info.family !== 'inet') {
				continue;
			}

			ownAddresses.add(info.local);
			const subnet = subnetOf(info.local, info.prefixlen);
			if (!subnet) {
				continue;
			}

			if (entry.ifname === defaultInterface && !localSubnet) {
				localSubnet = subnet;
			} else {
				ownSubnets.push(subnet);
			}
		}
	}
	return { ownAddresses, ownSubnets, localSubnet };
};

const directionOf = (flow, ownAddresses) => {
	if (ownAddresses.has(flow.destination)) {
		return { peer: flow.source, isInbound: true };
	}

	if (ownAddresses.has(flow.source) || ownAddresses.has(flow.replyDestination)) {
		return { peer: flow.destination, isInbound: false };
	}

	return null;
};

const placeOf = (peer, network) => {
	const value = addressNumber(peer);
	if (value === null || network.ownAddresses.has(peer)) {
		return null;
	}

	const firstOctet = value >>> 24;
	const secondOctet = (value >>> 16) & 255;
	if (firstOctet >= FIRST_MULTICAST_OCTET || firstOctet === LOOPBACK_OCTET || (firstOctet === LINK_LOCAL[0] && secondOctet === LINK_LOCAL[1])) {
		return null;
	}

	if (network.localSubnet && isInSubnet(value, network.localSubnet)) {
		return (value === network.localSubnet.network || value === network.localSubnet.broadcast ? null : 'local');
	}

	if (network.ownSubnets.some((subnet) => { return isInSubnet(value, subnet); })) {
		return null;
	}

	return 'internet';
};

const hasTrafficWatchers = (module) => {
	return [...module.nsp.sockets.values()].some((socket) => {
		return socket.data.isWatchingTraffic && module.matches(socket, 'admin');
	});
};

const getTraffic = async (module) => {
	if (!hasTrafficWatchers(module)) {
		return;
	}

	try {
		const [{ stdout }, network] = await Promise.all([execa('conntrack', ['-L', '-o', 'id']), readNetwork()]);
		const now = Date.now();
		const previous = (flowSnapshot && now - flowSnapshot.time <= SNAPSHOT_MAX_AGE_MS ? flowSnapshot : null);
		const elapsed = (previous ? (now - previous.time) / 1000 : 0);
		const counters = new Map();
		const internet = { rx: 0, tx: 0 };
		const devices = new Map();
		for (const flow of readFlows(stdout)) {
			counters.set(flow.id, { sent: flow.sent, replied: flow.replied });
			const direction = directionOf(flow, network.ownAddresses);
			const place = (direction ? placeOf(direction.peer, network) : null);
			if (!place) {
				continue;
			}

			if (place === 'local' && !devices.has(direction.peer)) {
				devices.set(direction.peer, { address: direction.peer, rx: 0, tx: 0 });
			}
			if (elapsed > 0) {
				const target = (place === 'internet' ? internet : devices.get(direction.peer));
				const before = previous.counters.get(flow.id);
				const sentDelta = Math.max(0, flow.sent - (before?.sent ?? 0));
				const repliedDelta = Math.max(0, flow.replied - (before?.replied ?? 0));
				target.rx += (direction.isInbound ? sentDelta : repliedDelta) / elapsed;
				target.tx += (direction.isInbound ? repliedDelta : sentDelta) / elapsed;
			}
		}
		flowSnapshot = { time: now, counters };
		module.setState('traffic', { internet, devices: [...devices.values()] });
	} catch (error) {
		flowSnapshot = null;
		module.setState('traffic', false);
	}
	module.emitState('traffic');
};

const watchTraffic = async (isWatching, socket, module) => {
	socket.data.isWatchingTraffic = Boolean(isWatching);
	if (socket.data.isWatchingTraffic) {
		await getTraffic(module);
	}
	return { status: 'succeeded' };
};

const register = (module) => {
	module.declareState({
		traffic: { event: 'host:traffic', audience: 'admin' }
	});
};

export default {
	name: 'traffic',
	register,
	commands: {
		'host:traffic:watch': { handler: watchTraffic }
	},
	pollers: [
		{ run: getTraffic, interval: 2000, audience: 'admin' }
	]
};

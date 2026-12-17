import DataService from '../database/data_service.js';
import { holdsVirtualIp } from './virtual_ip.js';

const createPeerSync = ({ log, label, event, recipients, buildPayload, discover, call }) => {
	let syncing = false;
	let syncAgain = false;
	const sent = new Map();

	return async () => {
		if (syncing) {
			syncAgain = true;
			return;
		}

		syncing = true;
		try {
			do {
				syncAgain = false;
				const configuration = await DataService.getConfiguration();
				const visible = new Set(discover().map((node) => { return node.id; }));
				const targets = recipients(configuration, visible);
				if (!targets.length || !await holdsVirtualIp()) {
					sent.clear();
					continue;
				}

				sent.forEach((digest, peerId) => {
					if (!targets.some((peer) => { return peer.id === peerId; })) {
						sent.delete(peerId);
					}
				});
				const payload = await buildPayload();
				if (payload === null) {
					continue;
				}

				const digest = JSON.stringify(payload);
				for (const peer of targets.filter((entry) => { return sent.get(entry.id) !== digest; })) {
					sent.set(peer.id, digest);
					try {
						await call(peer.id, event, payload);
						log.info(`Sent ${label} to ${peer.name || peer.address}.`);
					} catch (error) {
						sent.delete(peer.id);
						log.warn(`Could not send ${label} to ${peer.name || peer.address}:`, error);
					}
				}
			} while (syncAgain);
		} catch (error) {
			log.warn(`Could not send ${label}:`, error);
		} finally {
			syncing = false;
		}
	};
};

const visiblePeers = (configuration, visible) => {
	return (configuration.peers || []).filter((peer) => { return visible.has(peer.id); });
};

const externalRecipients = (configuration) => {
	return (configuration.externalPeers || []).filter((peer) => { return peer.role === 'recipient'; });
};

export {
	createPeerSync,
	visiblePeers,
	externalRecipients
};

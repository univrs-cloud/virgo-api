import os from 'os';
import DataService from '../database/data_service.js';
import * as traefikConfig from './traefik_config.js';
import { holdsAddress } from './network.js';

const readNodeNames = async () => {
	const peers = ((await DataService.getConfiguration()).peers || []);
	return [os.hostname(), ...peers.map((peer) => { return peer.name; })].filter(Boolean).map((name) => { return String(name).toLowerCase(); });
};

const getShortcutOwner = async (url) => {
	const clusterDomain = String(traefikConfig.getClusterDomain() || '').toLowerCase();
	let hostname = '';
	try {
		hostname = new URL(String(url || '')).hostname.toLowerCase();
	} catch (error) {
		return null;
	}

	if (!clusterDomain || !hostname.endsWith(`.${clusterDomain}`)) {
		return null;
	}

	const label = hostname.slice(0, -(clusterDomain.length + 1)).split('.').pop();
	return ((await readNodeNames()).includes(label) ? label : null);
};

const holdsVirtualIp = async () => {
	const { virtualIp } = await DataService.getConfiguration();
	return Boolean(virtualIp?.address && await holdsAddress(virtualIp.address));
};

const assertShortcutHere = async (url) => {
	const owner = await getShortcutOwner(url);
	if (owner && owner !== os.hostname().toLowerCase()) {
		throw new Error(`This address belongs to ${owner}. Create or change the shortcut on ${owner}.`);
	}

	if (!owner && !await holdsVirtualIp()) {
		throw new Error('Shortcuts shared by the cluster are created and changed on the node holding the virtual IP.');
	}
};

const readReceivedShortcuts = async () => {
	return ((await DataService.getConfiguration()).receivedShortcuts || []);
};

export {
	getShortcutOwner,
	assertShortcutHere,
	readReceivedShortcuts
};

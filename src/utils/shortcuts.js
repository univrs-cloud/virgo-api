import os from 'os';
import DataService from '../database/data_service.js';
import * as traefikConfigUtils from './traefik_config.js';
import * as virtualIpUtils from './virtual_ip.js';

const readNodeNames = async () => {
	const peers = ((await DataService.getConfiguration()).peers || []);
	return [os.hostname(), ...peers.map((peer) => { return peer.name; })].filter(Boolean).map((name) => { return String(name).toLowerCase(); });
};

const assertSubdomainFree = async (subdomain) => {
	if (subdomain && (await readNodeNames()).includes(String(subdomain).toLowerCase())) {
		throw new Error(`'${subdomain}' is a node's name, choose another subdomain.`);
	}
};

const getShortcutOwner = async (url) => {
	const clusterDomain = String(traefikConfigUtils.getClusterDomain() || '').toLowerCase();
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

const assertShortcutHere = async (url) => {
	const owner = await getShortcutOwner(url);
	if (owner && owner !== os.hostname().toLowerCase()) {
		throw new Error(`This address belongs to ${owner}. Create or change the shortcut on ${owner}.`);
	}

	if (!owner && !await virtualIpUtils.holdsVirtualIp()) {
		throw new Error('Shortcuts shared by the cluster are created and changed on the node holding the virtual IP.');
	}
};

const readReceivedShortcuts = async () => {
	return ((await DataService.getConfiguration()).receivedShortcuts || []);
};

export {
	assertSubdomainFree,
	getShortcutOwner,
	assertShortcutHere,
	readReceivedShortcuts
};

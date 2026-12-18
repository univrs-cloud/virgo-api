import fs from 'fs/promises';
import { execa } from 'execa';
import { createLog } from './log.js';

const log = createLog('network');

const BOND_NAME = 'bond0';
const SYS_CLASS_NET = '/sys/class/net';
const ARPHRD_ETHER = '1';
const DNS_LABEL_PATTERN = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/i;
const MDNS_SERVICE_TYPE = '_univrs._tcp';

const pathExists = async (path) => {
	try {
		await fs.access(path);
		return true;
	} catch (error) {
		return false;
	}
};

const readInterfaceAttribute = async (interfaceName, attribute) => {
	try {
		return (await fs.readFile(`${SYS_CLASS_NET}/${interfaceName}/${attribute}`, 'utf8')).trim();
	} catch (error) {
		return null;
	}
};

const isStackedInterface = async (interfaceName) => {
	try {
		return (await fs.readdir(`${SYS_CLASS_NET}/${interfaceName}`)).some((entry) => { return entry.startsWith('lower_'); });
	} catch (error) {
		return true;
	}
};

const isPhysicalInterface = async (interfaceName) => {
	if (!await pathExists(`${SYS_CLASS_NET}/${interfaceName}/device`)) {
		return false;
	}

	if (await pathExists(`${SYS_CLASS_NET}/${interfaceName}/wireless`) || await pathExists(`${SYS_CLASS_NET}/${interfaceName}/phy80211`)) {
		return false;
	}

	if (await readInterfaceAttribute(interfaceName, 'type') !== ARPHRD_ETHER) {
		return false;
	}

	const ifindex = await readInterfaceAttribute(interfaceName, 'ifindex');
	if (!ifindex || await readInterfaceAttribute(interfaceName, 'iflink') !== ifindex) {
		return false;
	}

	return !await isStackedInterface(interfaceName);
};

const getPhysicalInterfaceNames = async () => {
	try {
		const names = (await fs.readdir(SYS_CLASS_NET)).sort((first, second) => {
			return first.localeCompare(second, 'en', { numeric: true });
		});
		const physical = [];
		for (const name of names) {
			if (await isPhysicalInterface(name)) {
				physical.push(name);
			}
		}
		return physical;
	} catch (error) {
		return [];
	}
};

const getDefaultInterfaceName = async () => {
	try {
		const { stdout: routeOutput } = await execa('ip', ['-j', 'route', 'show', 'default']);
		return JSON.parse(routeOutput || '[]')[0]?.dev || null;
	} catch (error) {
		return null;
	}
};

/** Whether another host already answers for an address, asked the way a host asks before claiming one:
 * an ARP probe sent from 0.0.0.0, so a reply can only come from something that already owns it. Being
 * link-layer, this reaches the address whatever subnet it is in. Exit 1 is that reply. Any other
 * failure answers nothing — a node with no lease has no interface to probe from, which is exactly
 * the node that needs a static address — so that case is `null`: unknown, not free. */
const isAddressInUse = async (ipAddress) => {
	const device = await getDefaultInterfaceName() || BOND_NAME;
	try {
		await execa('arping', ['-D', '-q', '-c', '2', '-w', '3', '-I', device, ipAddress]);
		return false;
	} catch (error) {
		if (error.exitCode === 1) {
			return true;
		}

		log.warn(`Could not check whether ${ipAddress} is in use: ${error.shortMessage || error.message}`);
		return null;
	}
};

const getAddresses = async () => {
	try {
		const { stdout } = await execa('ip', ['-j', 'addr', 'show']);
		return JSON.parse(stdout || '[]');
	} catch (error) {
		return [];
	}
};

/** The node's own IPv4 address: the one on the interface the default route uses, skipping any address
 * it is only carrying on behalf of something else. A virtual IP sits on the same interface, so without
 * excluding it this can return the address that moves between nodes rather than the one that
 * identifies this node. */
const getOwnAddress = async (excludeAddress = null) => {
	const device = await getDefaultInterfaceName();
	if (!device) {
		return null;
	}

	const iface = (await getAddresses()).find((entry) => { return entry.ifname === device; });
	return iface?.addr_info?.find((info) => {
		return info.family === 'inet' && info.local !== excludeAddress;
	})?.local || null;
};

const holdsAddress = async (address) => {
	return (await getAddresses()).some((iface) => {
		return iface.addr_info?.some((info) => { return info.local === address; });
	});
};

export {
	BOND_NAME,
	SYS_CLASS_NET,
	DNS_LABEL_PATTERN,
	MDNS_SERVICE_TYPE,
	getPhysicalInterfaceNames,
	getDefaultInterfaceName,
	isAddressInUse,
	getAddresses,
	getOwnAddress,
	holdsAddress
};

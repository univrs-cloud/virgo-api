import fs from 'fs/promises';
import { execa } from 'execa';
import DataService from '../database/data_service.js';
import * as nodeDatabase from '../database/node.js';
import * as networkUtils from './network.js';

const VIRTUAL_IP_UNIT = 'virgo-virtual-ip.service';
const ENVIRONMENT_FILE = '/etc/default/virgo-virtual-ip';
const TAKEOVER_KEY = 'virtualIpTakeover';

const readEnvironmentFile = async () => {
	try {
		const contents = await fs.readFile(ENVIRONMENT_FILE, 'utf8');
		const values = Object.fromEntries(contents.split('\n').filter(Boolean).map((line) => {
			const [key, ...rest] = line.split('=');
			return [key.trim(), rest.join('=').trim()];
		}));
		if (!values.VIRTUAL_IP_ADDR) {
			return null;
		}

		return {
			address: values.VIRTUAL_IP_ADDR,
			netmask: (values.VIRTUAL_IP_CIDR || '').split('/')[1] || '',
			device: values.VIRTUAL_IP_DEV || networkUtils.BOND_NAME
		};
	} catch (error) {
		return null;
	}
};

const readConfiguration = async () => {
	if (!await nodeDatabase.ensureOpen()) {
		return await readEnvironmentFile();
	}

	return (await DataService.getConfiguration()).virtualIp || null;
};

const isEnabled = async () => {
	try {
		const { stdout } = await execa('systemctl', ['is-enabled', VIRTUAL_IP_UNIT]);
		return stdout.trim() === 'enabled';
	} catch (error) {
		return false;
	}
};

const holdsVirtualIp = async () => {
	const { virtualIp } = await DataService.getConfiguration();
	return Boolean(virtualIp?.address && await networkUtils.holdsAddress(virtualIp.address));
};

const alreadyHeldVirtualIp = async () => {
	return !(await DataService.getConfiguration())[TAKEOVER_KEY] && await holdsVirtualIp();
};

export {
	VIRTUAL_IP_UNIT,
	ENVIRONMENT_FILE,
	TAKEOVER_KEY,
	readEnvironmentFile,
	readConfiguration,
	isEnabled,
	holdsVirtualIp,
	alreadyHeldVirtualIp
};

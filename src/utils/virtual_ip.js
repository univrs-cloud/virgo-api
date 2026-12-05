import DataService from '../database/data_service.js';
import { holdsAddress } from './network.js';

const holdsVirtualIp = async () => {
	const { virtualIp } = await DataService.getConfiguration();
	return Boolean(virtualIp?.address && await holdsAddress(virtualIp.address));
};

export {
	holdsVirtualIp
};

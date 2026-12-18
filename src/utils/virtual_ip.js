import DataService from '../database/data_service.js';
import * as networkUtils from './network.js';

const VIRTUAL_IP_UNIT = 'virgo-virtual-ip.service';

const holdsVirtualIp = async () => {
	const { virtualIp } = await DataService.getConfiguration();
	return Boolean(virtualIp?.address && await networkUtils.holdsAddress(virtualIp.address));
};

export {
	VIRTUAL_IP_UNIT,
	holdsVirtualIp
};

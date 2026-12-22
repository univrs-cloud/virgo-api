import fs from 'fs/promises';
import { execa } from 'execa';
import validator from 'validator';
import DataService from '../../database/data_service.js';
import * as discovery from './discovery.js';
import * as networkUtils from '../../utils/network.js';
import * as virtualIpUtils from '../../utils/virtual_ip.js';
import { createLog } from '../../utils/log.js';

const log = createLog('host:virtual_ip');

const HANDOVER_TIMEOUT_MS = 15000;
const HANDOVER_INTERVAL_MS = 500;
const RETRY_INTERVAL_MS = 30000;
const HANDOVER_VISIBLE_TIMEOUT_MS = 5000;
const HANDOVER_SETTLE_MS = 60000;

let isVirtualIpMoving = false;
let movingTimer = null;
let movingQueue = Promise.resolve();
let isStopping = false;

const toInteger = (address) => {
	return address.split('.').reduce((total, octet) => { return ((total << 8) >>> 0) + Number(octet); }, 0) >>> 0;
};

const isSameSubnet = (first, second, prefixLength) => {
	const mask = (prefixLength === 0 ? 0 : (0xFFFFFFFF << (32 - prefixLength)) >>> 0);
	return ((toInteger(first) & mask) >>> 0) === ((toInteger(second) & mask) >>> 0);
};

const removeEnvironmentFile = async () => {
	try {
		await fs.unlink(virtualIpUtils.ENVIRONMENT_FILE);
	} catch (error) {}
};

const adoptEnvironmentConfiguration = async () => {
	if ((await DataService.getConfiguration()).virtualIp?.address) {
		return;
	}

	const configured = await virtualIpUtils.readEnvironmentFile();
	if (!configured) {
		return;
	}

	await DataService.setConfiguration('virtualIp', configured);
};

const writeEnvironmentFile = async ({ address, netmask, device }) => {
	const contents = `VIRTUAL_IP_ADDR=${address}\nVIRTUAL_IP_CIDR=${address}/${netmask}\nVIRTUAL_IP_DEV=${device}\n`;
	await fs.writeFile(virtualIpUtils.ENVIRONMENT_FILE, contents, 'utf8');
};

/** The virtual IP must never move on its own, so claiming is the only operation that probes: if
 * another host already answers, this node stands down rather than creating a duplicate address. */
const assertUnheld = async (address) => {
	if (!await networkUtils.holdsAddress(address) && await networkUtils.isAddressInUse(address) === true) {
		throw new Error(`${address} is already held by another host on the network.`);
	}
};

const claim = async (address) => {
	await assertUnheld(address);
	await execa('systemctl', ['enable', '--now', virtualIpUtils.VIRTUAL_IP_UNIT]);
};

const standDown = async () => {
	await execa('systemctl', ['disable', '--now', virtualIpUtils.VIRTUAL_IP_UNIT]);
};

/** Validated against the interface configuration being submitted, not against what the node currently
 * holds: the two are written in one job, and the virtual IP has to make sense on the addressing the
 * node is moving to. */
const validate = (virtualIp, config) => {
	if (!validator.isIP(virtualIp || '', 4)) {
		throw new Error(`${virtualIp} is not a valid IPv4 address.`);
	}

	if (config.method !== 'manual') {
		throw new Error(`A virtual IP needs a static address; it cannot be used with automatic addressing.`);
	}

	if (virtualIp === config.ipAddress) {
		throw new Error(`The virtual IP cannot be the same as the node's own address.`);
	}

	const prefixLength = Number.parseInt(config.netmask, 10);
	if (!Number.isInteger(prefixLength) || prefixLength < 1 || prefixLength > 32) {
		throw new Error(`${config.netmask} is not a valid netmask.`);
	}

	if (!validator.isIP(config.ipAddress || '', 4)) {
		throw new Error(`${config.ipAddress} is not a valid IPv4 address.`);
	}

	if (!isSameSubnet(virtualIp, config.ipAddress, prefixLength)) {
		throw new Error(`${virtualIp} is not in the same subnet as ${config.ipAddress}/${prefixLength}.`);
	}
};

/** A node that has no virtual IP of its own may not claim one while another node on the segment
 * already carries one — those two should be paired instead, and two unrelated holders is the state
 * the design exists to avoid. A node that already has one may keep changing it.
 *
 * Enforced here rather than only in the form: a disabled input is not a permission check, and the CLI
 * reaches this same job. Discovery failing answers nothing, so it fails open with a warning and
 * leaves the ARP probe in `claim()` as the check that can still prove a collision. */
/** Holding the address is what earns the right to change it — not merely having it configured. A
 * standby has the address in its configuration precisely so it can take over later, so treating that
 * as ownership would let the node that must not touch the address be the one allowed to. */
const assertClaimable = async () => {
	const configured = await virtualIpUtils.readConfiguration();
	if (configured?.address && await networkUtils.holdsAddress(configured.address)) {
		return;
	}

	let peers = [];
	try {
		peers = await discovery.discover();
	} catch (error) {
		log.warn(`Could not check the network for other virtual IPs: ${error.shortMessage || error.message}`);
		return;
	}

	const holder = peers.find((peer) => { return Boolean(peer.virtualIp); });
	if (holder) {
		throw new Error(`${holder.name || holder.address} already has virtual IP ${holder.virtualIp}. Join that node instead of configuring a second one.`);
	}
};

/** A node that shares an address with another has to sit in the same subnet as it, or it could never
 * answer for it. Enforced here as well as in the form because the CLI reaches the same job, and
 * because discovery may have moved on since the form was filled in. */
const validateAgainstPeers = (config) => {
	const holder = discovery.discover().find((node) => { return Boolean(node.virtualIp); });
	if (!holder) {
		return;
	}

	const prefixLength = Number.parseInt(config.netmask, 10);
	if (!isSameSubnet(config.ipAddress, holder.virtualIp, prefixLength)) {
		throw new Error(`${config.ipAddress}/${prefixLength} is not in the same subnet as ${holder.virtualIp}, the virtual IP on ${holder.name || holder.address}.`);
	}
};

/** Applied after the bond is up, because bringing the connection up flushes the interface's
 * addresses. An empty value removes the virtual IP rather than leaving a stale one behind. */
/** `undefined` means the submission did not carry a virtual IP and this leaves it alone; an empty
 * value means the operator cleared it. The two are not the same, and conflating them made every
 * interface edit that omitted the field — a DNS change from the CLI, a locked field in the modal —
 * silently drop the address. */
const apply = async (virtualIp, config, module) => {
	if (virtualIp === undefined) {
		return;
	}

	const device = await networkUtils.getDefaultInterfaceName() || networkUtils.BOND_NAME;
	if (!virtualIp) {
		if (await virtualIpUtils.readConfiguration()) {
			await standDown();
			await removeEnvironmentFile();
			await DataService.setConfiguration('virtualIp', null);
			module.eventEmitter.emit('host:network:virtualIp:updated');
		}

		return;
	}

	validate(virtualIp, config);
	await assertClaimable();
	await assertUnheld(virtualIp);
	await execa('systemctl', ['stop', virtualIpUtils.VIRTUAL_IP_UNIT]);
	await writeEnvironmentFile({ address: virtualIp, netmask: config.netmask, device });
	await DataService.setConfiguration('virtualIp', { address: virtualIp, netmask: config.netmask, device });
	await execa('systemctl', ['enable', '--now', virtualIpUtils.VIRTUAL_IP_UNIT]);
	module.eventEmitter.emit('host:network:virtualIp:updated');
};

/** Taking the address over means the node holding it has to let go first, and only an adopted node can
 * be asked to. That is what the key exchanged at adoption authorises. A holder that was never adopted
 * cannot be asked, so the ARP probe in `claim()` refuses rather than creating a duplicate address. */
const waitForRelease = async (address) => {
	const deadline = Date.now() + HANDOVER_TIMEOUT_MS;
	while (Date.now() < deadline) {
		if (await networkUtils.isAddressInUse(address) !== true) {
			return true;
		}

		await new Promise((resolve) => { setTimeout(resolve, HANDOVER_INTERVAL_MS); });
	}

	return false;
};

/** Written but never claimed: the unit is left disabled, so taking the address over stays a deliberate
 * act. Clearing removes the configuration without touching the address, which this node does not hold. */
const storeConfiguration = async (received, module) => {
	const device = await networkUtils.getDefaultInterfaceName() || networkUtils.BOND_NAME;
	const configuration = (received?.address ? { address: received.address, netmask: received.netmask, device } : null);
	try {
		if (configuration) {
			await writeEnvironmentFile(configuration);
		}

		await DataService.setConfiguration('virtualIp', configuration);
		module.eventEmitter.emit('host:network:virtualIp:updated');
	} catch (error) {
		log.warn(`Could not store the virtual IP from the other node: ${error.shortMessage || error.message}`);
	}
};

/** Adoption tells this node which address the pair shares. It never overwrites, because a node that
 * already has one is either the holder or a standby that was told by the holder. */
const adoptConfiguration = async (received, module) => {
	if (await virtualIpUtils.readConfiguration()) {
		return;
	}

	await storeConfiguration(received, module);
};

/** The holder changed the address, so a standby has to follow or it keeps a configuration for an
 * address nobody has — which reads in the UI as a node that simply cannot take over, with nothing said.
 *
 * Refused while this node holds its own address: propagation only ever runs from the holder outwards,
 * and this is what stops a standby rewriting the node that actually has the address. An unchanged
 * value is dropped rather than rewritten, which is also what stops two nodes echoing a clear at each
 * other forever. */
const receiveConfiguration = async (received, module) => {
	const current = await virtualIpUtils.readConfiguration();
	if (current?.address && await networkUtils.holdsAddress(current.address)) {
		return;
	}

	if ((current?.address || null) === (received?.address || null) && (current?.netmask || null) === (received?.netmask || null)) {
		return;
	}

	await storeConfiguration(received, module);
};

/** Best effort, and deliberately not awaited by whatever changed the address: a peer that is switched
 * off must not make configuring a virtual IP fail. Peers missed here are caught when they next appear
 * on the network and reconcile. */
const propagate = async (module) => {
	const configuration = await virtualIpUtils.readConfiguration();
	if (configuration?.address && !await networkUtils.holdsAddress(configuration.address)) {
		return;
	}

	await module.getPlugin('peer')?.broadcast('virtualIp:configure', {
		virtualIp: (configuration?.address ? { address: configuration.address, netmask: configuration.netmask } : null)
	});
};

const waitForHandover = async (holderId) => {
	const deadline = Date.now() + HANDOVER_VISIBLE_TIMEOUT_MS;
	while (Date.now() < deadline && !discovery.discover().some((node) => { return node.id === holderId && node.isVirtualIpMoving; })) {
		await new Promise((resolve) => { setTimeout(resolve, HANDOVER_INTERVAL_MS); });
	}
};

const askToRelease = async (peer, holder, address) => {
	try {
		await peer.call(holder.id, 'virtualIp:release');
	} catch (error) {
		if (await networkUtils.isAddressInUse(address) !== false) {
			throw error;
		}

		log.warn(`${holder.name || holder.address} does not answer and no longer holds ${address}; taking it over:`, error);
		return false;
	}

	if (!await waitForRelease(address)) {
		throw new Error(`${holder.name || holder.address} did not release ${address}.`);
	}

	return true;
};

const promote = async (job, module) => {
	const { holderId: handingOverId, isContinued } = (job.data.config || {});
	const configuration = await virtualIpUtils.readConfiguration();
	if (!configuration?.address) {
		throw new Error(`No virtual IP is configured on this node.`);
	}

	if (await networkUtils.holdsAddress(configuration.address)) {
		if (isContinued) {
			module.eventEmitter.emit('host:network:virtualIp:updated');
		}

		return `${configuration.address} is already held by this node.`;
	}

	const peer = module.getPlugin('peer');
	const { peers, virtualIpHolder } = await DataService.getConfiguration();
	const handingOver = (peers || []).find((entry) => { return entry.id === handingOverId; });
	const holder = (handingOver ?? (isContinued ? null : await peer?.findHolder(configuration.address)));
	const holderId = (holder?.id ?? virtualIpHolder);
	if (holder && !handingOver) {
		try {
			await module.updateJobProgress(job, `Asking ${holder.name || holder.address} to hand ${configuration.address} over...`);
			await peer.call(holder.id, 'virtualIp:handover');
			await waitForHandover(holder.id);
			return `${holder.name || holder.address} is stopping its apps and replicating the latest data. This node takes over ${configuration.address} when that is done.`;
		} catch (error) {
			if (await networkUtils.isAddressInUse(configuration.address) !== false) {
				throw error;
			}

			log.warn(`${holder.name || holder.address} does not answer and no longer holds ${configuration.address}; taking it over:`, error);
		}
	}

	let hasReleased = false;
	await DataService.setConfiguration(virtualIpUtils.TAKEOVER_KEY, true);
	try {
		if (handingOver) {
			await module.updateJobProgress(job, `Asking ${holder.name || holder.address} to release ${configuration.address}...`);
			hasReleased = await askToRelease(peer, holder, configuration.address);
		}

		await module.updateJobProgress(job, `Claiming ${configuration.address}...`);
		await writeEnvironmentFile(configuration);
		await claim(configuration.address);
	} catch (error) {
		if (!isStopping) {
			await DataService.setConfiguration(virtualIpUtils.TAKEOVER_KEY, null);
		}

		throw error;
	}

	module.eventEmitter.emit('host:network:virtualIp:updated');
	if (!holderId || hasReleased) {
		return `${configuration.address} is now held by this node.`;
	}

	await module.updateJobProgress(job, 'Checking the node that held the virtual IP before...');
	try {
		const removed = await peer?.removeUnreachable(holderId);
		return `${configuration.address} is now held by this node.${(removed ? ` ${removed.name || removed.address} did not answer and was removed from the cluster.` : '')}`;
	} catch (error) {
		log.warn('Could not remove the node that held the virtual IP before:', error);
		return `${configuration.address} is now held by this node, but the node that held it before could not be removed. Remove it from the dashboard.`;
	}
};

/** The mirror of taking over, and deliberately not a local release: letting go first would leave the
 * address unheld if the other node could not be reached. Asking it to take over instead means it runs
 * its own promote, which asks this node to release and only then claims — so a peer that cannot be
 * reached leaves the address exactly where it was. */
const moveToPeer = async (job, module) => {
	const { config } = job.data;
	const configuration = await virtualIpUtils.readConfiguration();
	if (!configuration?.address) {
		throw new Error(`No virtual IP is configured on this node.`);
	}

	if (!await networkUtils.holdsAddress(configuration.address)) {
		throw new Error(`This node is not holding ${configuration.address}.`);
	}

	const peer = module.getPlugin('peer');
	const restore = await module.getPlugin('switch_over').prepare(job, config.peerId);
	await module.updateJobProgress(job, `Handing ${configuration.address} over...`);
	try {
		await peer?.call(config.peerId, 'virtualIp:promote');
	} catch (error) {
		await restore();
		throw error;
	}

	return `${configuration.address} handed over.`;
};

const setVirtualIpMoving = (isActive, module) => {
	clearTimeout(movingTimer);
	isVirtualIpMoving = isActive;
	module.eventEmitter.emit('host:network:virtualIp:moving:updated', isActive);
};

const propagateMoving = (isActive, module) => {
	movingQueue = movingQueue.then(() => { return module.getPlugin('peer')?.broadcast('virtualIp:moving', { isActive }); }).catch((error) => {
		log.warn('Could not tell the other nodes whether the virtual IP is being handed over:', error);
	});
};

const finishHandover = async (module) => {
	const { virtualIp } = await DataService.getConfiguration();
	if (isVirtualIpMoving && discovery.discover().some((node) => { return node.holdsVirtualIp && node.virtualIp === virtualIp?.address; }) && !await networkUtils.holdsAddress(virtualIp.address)) {
		setVirtualIpMoving(false, module);
	}
};

const cancelHandover = async (module) => {
	setVirtualIpMoving(false, module);
	if (await virtualIpUtils.holdsVirtualIp()) {
		await module.getPlugin('switch_over').cancel('The other node did not take over the virtual IP. Try again.');
	}
};

const handover = async (job, module) => {
	const { config } = job.data;
	if (isVirtualIpMoving && !config.isRequested) {
		throw new Error('The virtual IP is already being handed over.');
	}

	setVirtualIpMoving(true, module);
	try {
		const message = await moveToPeer(job, module);
		movingTimer = setTimeout(() => {
			cancelHandover(module).catch((error) => { log.error('Could not cancel the handover:', error); });
		}, HANDOVER_SETTLE_MS);
		return message;
	} catch (error) {
		setVirtualIpMoving(false, module);
		if (config.isRequested && !isStopping) {
			await reportFailure(config.peerId, error, module);
		}

		throw error;
	}
};

const reportFailure = async (peerId, { message }, module) => {
	try {
		await module.getPlugin('peer').call(peerId, 'virtualIp:handover:failed', { message });
	} catch (error) {
		log.warn('Could not tell the other node that the virtual IP was not handed over:', error);
	}
};

const requestHandover = async (peer, module) => {
	if (isVirtualIpMoving) {
		throw new Error('The virtual IP is already being handed over.');
	}

	setVirtualIpMoving(true, module);
	if (!await module.addJob('host:network:virtualIp:handover', { config: { peerId: peer.id, isRequested: true }, username: peer.name || 'peer' })) {
		setVirtualIpMoving(false, module);
		throw new Error('Could not hand the virtual IP over.');
	}
};

const continueTakeover = async (module) => {
	if ((await DataService.getConfiguration())[virtualIpUtils.TAKEOVER_KEY]) {
		await module.addJob('host:network:virtualIp:promote', { config: { isContinued: true } });
	}
};

const handoverFailed = async (job) => {
	throw new Error(job.data.config.message);
};

const release = async (job, module) => {
	const configuration = await virtualIpUtils.readConfiguration();
	if (!configuration?.address) {
		throw new Error(`No virtual IP is configured on this node.`);
	}

	await module.updateJobProgress(job, `Releasing ${configuration.address}...`);
	await standDown();
	module.eventEmitter.emit('host:network:virtualIp:updated');
	return `${configuration.address} released.`;
};

/** Bringing bond0 up flushes its addresses, so a network change silently drops the virtual IP unless
 * the unit is restarted behind it. keepalived did this by itself; this is the replacement. */
const reassert = async (module) => {
	const configuration = await virtualIpUtils.readConfiguration();
	if (!configuration?.address || !await virtualIpUtils.isEnabled()) {
		return;
	}

	try {
		await execa('systemctl', ['restart', virtualIpUtils.VIRTUAL_IP_UNIT]);
		module.eventEmitter.emit('host:network:virtualIp:updated');
	} catch (error) {
		log.warn(`Could not re-assert the virtual IP: ${error.shortMessage || error.message}`);
	}
};

/** The unit's own announcement can be lost at boot: bond0 is created with updelay=10000, so the link
 * may not carry traffic when ExecStartPost runs. Re-announcing once virgo-api is up leaves the
 * router's ARP cache correct either way. */
const announce = async () => {
	const configuration = await virtualIpUtils.readConfiguration();
	if (!configuration?.address || !await networkUtils.holdsAddress(configuration.address)) {
		return;
	}

	try {
		await execa('arping', ['-U', '-q', '-c', '3', '-I', configuration.device || networkUtils.BOND_NAME, configuration.address]);
	} catch (error) {
		log.warn(`Could not announce the virtual IP: ${error.shortMessage || error.message}`);
	}
};

const retryClaim = async (module) => {
	const { stdout } = await execa('systemctl', ['is-active', virtualIpUtils.VIRTUAL_IP_UNIT], { reject: false });
	if (stdout.trim().toLowerCase() !== 'failed' || !await virtualIpUtils.isEnabled()) {
		return;
	}

	const configuration = await virtualIpUtils.readConfiguration();
	if (!configuration?.address) {
		return;
	}

	const { exitCode } = await execa('systemctl', ['start', virtualIpUtils.VIRTUAL_IP_UNIT], { reject: false });
	if (exitCode === 0 && await networkUtils.holdsAddress(configuration.address)) {
		log.info(`Claimed ${configuration.address} after the check at boot could not.`);
		module.eventEmitter.emit('host:network:virtualIp:updated');
	}
};

const rememberHolder = async (module) => {
	const { virtualIp, virtualIpHolder } = await DataService.getConfiguration();
	if (!virtualIp?.address) {
		return;
	}

	const holder = await module.getPlugin('peer')?.findHolder(virtualIp.address);
	const holderId = (await networkUtils.holdsAddress(virtualIp.address) ? null : (holder?.id ?? virtualIpHolder ?? null));
	if (holderId !== (virtualIpHolder ?? null) && await DataService.setConfiguration('virtualIpHolder', holderId)) {
		module.eventEmitter.emit('host:network:virtualIp:holder:updated');
	}
};

const register = (module) => {
	for (const event of ['host:discovery:updated', 'host:peers:updated', 'host:network:virtualIp:updated']) {
		module.eventEmitter.on(event, () => {
			rememberHolder(module).catch((error) => { log.warn('Could not store which node holds the virtual IP:', error); });
		});
	}

	module.eventEmitter.on('host:discovery:updated', () => {
		finishHandover(module).catch((error) => { log.warn('Could not check whether the virtual IP was handed over:', error); });
	});
	module.eventEmitter.once('app:containers:fetched', () => {
		continueTakeover(module).catch((error) => { log.error('Could not continue the takeover that was interrupted:', error); });
	});
	module.eventEmitter.on('api:shutdown', () => {
		isStopping = true;
	});
	announce();
	setInterval(() => {
		retryClaim(module).catch((error) => {
			log.warn(`Could not retry claiming the virtual IP: ${error.shortMessage || error.message}`);
		});
	}, RETRY_INTERVAL_MS);
	module.eventEmitter.on('host:peer:virtualIp:received', (received) => {
		adoptConfiguration(received, module);
	});
	module.eventEmitter.on('host:peer:virtualIp:configure', (received) => {
		receiveConfiguration(received, module);
	});
	module.eventEmitter.on('host:network:virtualIp:updated', () => {
		propagate(module);
	});
	module.eventEmitter.on('host:network:virtualIp:moving:updated', (isActive) => {
		propagateMoving(isActive, module);
	});
	module.eventEmitter.on('host:network:interface:updated', () => {
		reassert(module);
	});
	module.eventEmitter.on('host:network:identifier:updated', () => {
		reassert(module);
	});
};

export default {
	name: 'virtual_ip',
	register,
	apply,
	validate,
	validateAgainstPeers,
	adoptEnvironmentConfiguration,
	requestHandover,
	isVirtualIpMoving: () => { return isVirtualIpMoving; },
	commands: {
		'host:network:virtualIp:handover': { job: 'host:network:virtualIp:handover' },
		'host:network:virtualIp:promote': { job: 'host:network:virtualIp:promote' }
	},
	jobs: {
		'host:network:virtualIp:promote': promote,
		'host:network:virtualIp:handover': handover,
		'host:network:virtualIp:handover:failed': handoverFailed,
		'host:network:virtualIp:release': release
	}
};

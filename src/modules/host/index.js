import os from 'os';
import fsSync, { promises as fs } from 'fs';
import { execa } from 'execa';
import si from 'systeminformation';
import camelcaseKeys from 'camelcase-keys';
import pkg from '../../../package.json' with { type: 'json' };
import BaseModule from '../base.js';
import DataService from '../../database/data_service.js';
import * as setupStateUtils from '../../utils/setup_state.js';
import * as networkUtils from '../../utils/network.js';
import * as virtualIpUtils from '../../utils/virtual_ip.js';
import { createLog } from '../../utils/log.js';

const log = createLog('host');

const { version } = pkg;

class HostModule extends BaseModule {
	#etcHostsFile = '/etc/hosts';
	#updateExitStatusFile = '/var/www/virgo-api/update_exit_code';
	#updateProgressFile = '/var/www/virgo-api/update_progress';
	#updateFile = '/var/www/virgo-api/update.log';
	#updatePidFile = '/var/www/virgo-api/update.pid';
	#updatePid = null;
	#changelogs = new Map();
	#sourceChangelogs = new Map();
	#updateCompletionPromise = null;
	#updateCompletionGeneration = 0;
	#readyPromise;

	constructor() {
		super('host');

		this.#readyPromise = this.#initialize();
		this.nsp.use(async (socket, next) => {
			try {
				await this.#readyPromise;
				next();
			} catch (error) {
				next(error);
			}
		});
		this.declareState({
			setupCompleted: { event: 'host:setupCompleted' },
			update: { event: 'host:update' },
			system: { event: 'host:system' },
			certificate: { event: 'host:certificate' },
			drives: { event: 'host:drives' },
			topologies: { event: 'host:storage:topologies' },
			storage: { event: 'host:storage' },
			importable: { event: 'host:storage:importable' },
			snapshots: { event: 'host:storage:snapshots', audience: 'admin' },
			snapshotRules: { event: 'host:snapshotRules', audience: 'admin' },
			replications: { event: 'host:replications', audience: 'admin' },
			receivedReplications: { event: 'host:replications:received', audience: 'admin' },
			time: { event: 'host:time' },
			rebootRequired: { event: 'host:rebootRequired', audience: 'admin' },
			updates: {
				event: 'host:updates',
				gated: true,
				project: (value, tier) => { return (tier === 'admin' ? value : []); }
			}
		});
		this.setState('system', {
			api: {
				version: version
			},
			zfs: {
				version: ''
			}
		});
		(async () => {
			await this.#loadVirtualIp();
			this.emitState('system');
		})();
		(async () => {
			const [system, cpu] = await Promise.all([si.system(), si.cpu()]);
			this.mergeState('system', { ...system, cpu });
			try {
				const { stdout: zfsVersion } = await execa('zfs', ['version', '-j']);
				this.mergeState('system', {
					zfs: { version: JSON.parse(zfsVersion).zfs_version.kernel.replace('zfs-kmod-', '') }
				});
			} catch (error) {
				log.error(error);
			}
			this.emitState('system');
		})();
		this.#loadRebootRequired();
		this.eventEmitter
			.on('host:updates:updated', () => {
				this.emitState('updates');
			})
			.on('host:network:identifier:updated', async () => {
				await this.#loadNetworkIdentifier();
				this.emitState('system');
			})
			.on('host:network:interface:updated', async () => {
				await this.#loadNetworkInterfaces();
				this.emitState('system');
				this.eventEmitter.emit('host:network:interfaces:loaded');
			})
			.on('host:network:virtualIp:updated', async () => {
				await this.#loadVirtualIp();
				this.emitState('system');
			})
			.on('host:network:virtualIp:moving:updated', async () => {
				await this.#loadVirtualIp();
				this.emitState('system');
			})
			.on('host:network:virtualIp:holder:updated', async () => {
				await this.#loadVirtualIp();
				this.emitState('system');
			});
	}

	get etcHosts() {
		return this.#etcHostsFile;
	}

	get updateExitStatusFile() {
		return this.#updateExitStatusFile;
	}

	get updatePidFile() {
		return this.#updatePidFile;
	}

	get updateFile() {
		return this.#updateFile;
	}

	get updateProgressFile() {
		return this.#updateProgressFile;
	}

	get updatePid() {
		return this.#updatePid;
	}

	set updatePid(value) {
		this.#updatePid = value;
	}

	resetUpdateTracking() {
		this.#updateCompletionGeneration++;
		this.#updateCompletionPromise = null;
		this.updatePid = null;
	}

	get updateCompletionPromise() {
		return this.#updateCompletionPromise;
	}

	async awaitUpdateCompletion() {
		const pending = this.#updateCompletionPromise;
		if (pending) {
			try {
				await pending;
			} catch { }
		}
	}

	emitUpdateState() {
		const update = this.getState('update');
		if (update === undefined) {
			return;
		}

		this.emitState('update');
		this.eventEmitter.emit('host:update:updated', update);
	}

	async syncUpdatePidFromFile() {
		this.updatePid = await this.#readPidFromFile();
	}

	async hasActiveUpdateOnDisk() {
		if (await this.isUpdateInProgress()) {
			return true;
		}

		return (await this.#readUpdateExitCode()) !== null;
	}

	async onConnection(socket) {
		if (this.getState('reboot') === undefined) {
			socket.emit('host:reboot', false);
		}
		if (this.getState('shutdown') === undefined) {
			socket.emit('host:shutdown', false);
		}
	}

	async checkUpdate() {
		await this.syncUpdatePidFromFile();
		const exitOnDisk = await this.#readUpdateExitCode();
		const updateState = this.getState('update');

		if (await this.isUpdateInProgress()) {
			await this.#ensureUpdateRunningState();
			this.#startUpdateCompletionTracking();
			return;
		}

		// Update finished (or API restarted before UI acknowledged): exit file is set until completeUpdate clears it.
		if (exitOnDisk !== null) {
			if (updateState === undefined) {
				await this.#hydrateUpdateStateFromDisk(exitOnDisk);
			}
			this.#startUpdateCompletionTracking();
			return;
		}

		// No exit on disk — either idle (files missing/empty) or process exited without writing an exit code.
		if (updateState?.state === 'running') {
			this.#startUpdateCompletionTracking();
			return;
		}

		// Idle: pid/exit/log files missing or empty (e.g. after acknowledge or app restart).
		this.setState('update', null);
		this.emitUpdateState();
	}

	async generateUpdates() {
		try {
			const response = await execa('apt-show-versions', ['-u']);
			const updates = response.stdout.trim();
			if (updates !== '') {
				const lines = updates.split('\n').map((line) => {
					return line.split(' ').filter((part) => { return part.length > 0; });
				}).filter((parts) => { return parts.length >= 5; });
				this.setState('updates', await Promise.all(lines.map(async (parts) => {
					const packageName = parts[0].split(':')[0];
					return {
						package: packageName,
						version: {
							installed: parts[1].split('~')[0],
							updatableTo: parts[4].split('~')[0]
						},
						changelog: await this.#loadChangelog(packageName, parts[1], parts[4])
					};
				})));
			} else {
				this.setState('updates', []);
			}
		} catch (error) {
			this.setState('updates', false);
		}
		this.eventEmitter.emit('host:updates:updated', this.getState('updates'));
	}

	async #loadChangelog(packageName, installedVersion, updatableToVersion) {
		const key = `${packageName} ${installedVersion} ${updatableToVersion}`;
		if (this.#changelogs.has(key)) {
			return this.#changelogs.get(key);
		}

		try {
			const text = await this.#fetchAptChangelog(packageName, updatableToVersion) ?? await this.#fetchSourceChangelog(packageName, updatableToVersion);
			if (text === null) {
				return null;
			}

			const entries = [];
			for (const entry of text.split(/\n(?=\S+ \([^)]+\) )/)) {
				const entryVersion = entry.match(/^\S+ \(([^)]+)\) /)?.[1];
				if (!entryVersion) {
					continue;
				}

				const { exitCode } = await execa('dpkg', ['--compare-versions', entryVersion, 'gt', installedVersion], { reject: false });
				if (exitCode !== 0) {
					break;
				}

				const date = entry.match(/^ -- .*?>  (.+)$/m)?.[1];
				const lines = entry.replace(/^ -- .*$/m, '').trim().split('\n');
				if (date) {
					lines[0] = `${lines[0]}; ${date.trim()}`;
				}
				entries.push(lines.join('\n').trim());
			}
			const changelog = (entries.length > 0 ? entries.join('\n\n') : null);
			this.#changelogs.set(key, changelog);
			return changelog;
		} catch (error) {
			return null;
		}
	}

	async #fetchAptChangelog(packageName, version) {
		const response = await execa('apt-get', ['changelog', '-qq', `${packageName}=${version}`], { env: { PAGER: 'cat' }, reject: false });
		return (response.exitCode === 0 ? response.stdout : null);
	}

	async #fetchSourceChangelog(packageName, version) {
		const uris = await execa('apt-get', ['download', '--print-uris', '-qq', `${packageName}=${version}`]);
		const packageUrl = uris.stdout.match(/^'([^']+)'/m)?.[1];
		if (!packageUrl) {
			return null;
		}

		const details = await execa('apt-cache', ['show', `${packageName}=${version}`]);
		const source = details.stdout.match(/^Source: (\S+)(?: \((\S+)\))?$/m);
		const sourceName = source?.[1] ?? packageName;
		const sourceVersion = (source?.[2] ?? version).replace(/^\d+:/, '');
		const url = `${packageUrl.slice(0, packageUrl.lastIndexOf('/'))}/${sourceName}_${sourceVersion}.debian.tar.xz`;
		if (!this.#sourceChangelogs.has(url)) {
			this.#sourceChangelogs.set(url, (async () => {
				const response = await fetch(url, { signal: AbortSignal.timeout(30000) });
				if (!response.ok) {
					return null;
				}

				const archive = Buffer.from(await response.arrayBuffer());
				const { stdout } = await execa('tar', ['-xJO', 'debian/changelog'], { input: archive });
				return stdout;
			})().catch(() => {
				this.#sourceChangelogs.delete(url);
				return null;
			}));
		}
		return this.#sourceChangelogs.get(url);
	}

	async isUpdateInProgress() {
		try {
			await this.syncUpdatePidFromFile();

			if (this.updatePid !== null) {
				try {
					process.kill(this.updatePid, 0);
					return true;
				} catch (error) {
					// PID is dead, but check if apt-get is still running (systemd upgrade case)
				}
	
				// Check if apt-get dist-upgrade is currently running (handles systemd upgrade case)
				try {
					const { stdout } = await execa('pgrep', ['-f', 'apt-get dist-upgrade']);
					const pids = stdout.trim().split('\n');
					if (pids.length > 0 && pids[0] !== '') {
						// Update the PID to the actual running process
						this.updatePid = parseInt(pids[0], 10);
						await fs.writeFile(this.updatePidFile, this.updatePid, 'utf8');
						return true;
					}
				} catch (error) {
					return false;
				}
			}
			
			return false;
		} catch (error) {
			return false;
		}
	}

	async #readPidFromFile() {
		try {
			const updatePid = (await fs.readFile(this.updatePidFile, { encoding: 'utf8', flag: 'r' })).trim();
			if (updatePid === '') {
				return null;
			}
			const parsedPid = parseInt(updatePid, 10);
			return Number.isFinite(parsedPid) ? parsedPid : null;
		} catch (error) {
			return null;
		}
	}

	async #waitForUpdateCompletion(updateLogsWatcher, generation) {
		while (await this.isUpdateInProgress()) {
			await new Promise((resolve) => { return setTimeout(resolve, 1000); });
		}

		await fs.writeFile(this.updatePidFile, '', 'utf8');
		this.updatePid = null;

		const exitCode = await this.#waitForUpdateExitCode();

		await updateLogsWatcher?.stop();

		if (generation !== this.#updateCompletionGeneration) {
			return;
		}

		if (this.getState('update') === null) {
			return;
		}

		const isRebootRequired = (await this.#loadRebootRequired()).length > 0;

		if (exitCode === null) {
			log.error('Exit code file is empty or missing after update finished');
		} else {
			log.info(`Update completed - exit code: ${exitCode}`);
		}

		const resolvedExitCode = (exitCode === null ? 1 : exitCode);
		const state = (resolvedExitCode === 0 ? 'succeeded' : 'failed');
		log.info(`Setting update state to: ${state} (exitCode: ${resolvedExitCode})`);
		const currentUpdate = this.getState('update') ?? { steps: [] };
		this.setState('update', { ...currentUpdate, isRebootRequired, state });
		this.emitUpdateState();
		this.generateUpdates();
	}

	async #hydrateUpdateStateFromDisk(exitCode) {
		let steps = [];
		try {
			const data = (await fs.readFile(this.updateFile, { encoding: 'utf8', flag: 'r' })).trim();
			if (data !== '') {
				steps = data.split('\n');
			}
		} catch (error) {}

		const isRebootRequired = (await this.#loadRebootRequired()).length > 0;

		const state = (exitCode === 0 ? 'succeeded' : 'failed');
		this.setState('update', { steps, isRebootRequired, state });
	}

	async #ensureUpdateRunningState() {
		const update = this.getState('update');
		if (update?.state === 'running') {
			return;
		}

		let steps = update?.steps ?? [];
		try {
			const data = (await fs.readFile(this.updateFile, { encoding: 'utf8', flag: 'r' })).trim();
			if (data !== '') {
				steps = data.split('\n');
			}
		} catch (error) {}

		this.setState('update', { steps, state: 'running' });
		this.emitUpdateState();
	}

	#startUpdateCompletionTracking() {
		if (this.#updateCompletionPromise) {
			return;
		}

		const generation = this.#updateCompletionGeneration;
		const watcherPlugin = this.getPlugin('watcher');
		let updateLogsWatcherPromise = Promise.resolve(null);
		if (watcherPlugin) {
			updateLogsWatcherPromise = watcherPlugin.watchUpdateLog(this);
		}

		this.#updateCompletionPromise = (async () => {
			try {
				const updateLogsWatcher = await updateLogsWatcherPromise;
				return await this.#waitForUpdateCompletion(updateLogsWatcher, generation);
			} finally {
				this.#updateCompletionPromise = null;
			}
		})();
	}

	async #readUpdateExitCode() {
		try {
			const exitCodeContent = (await fs.readFile(this.updateExitStatusFile, { encoding: 'utf8', flag: 'r' })).trim();
			if (exitCodeContent === '') {
				return null;
			}
			const exitCode = parseInt(exitCodeContent, 10);
			return Number.isFinite(exitCode) ? exitCode : null;
		} catch (error) {
			return null;
		}
	}

	async #waitForUpdateExitCode() {
		let exitCode = await this.#readUpdateExitCode();
		if (exitCode !== null) {
			return exitCode;
		}

		let retries = 10;
		while (retries > 0) {
			await new Promise((resolve) => { return setTimeout(resolve, 1000); });
			exitCode = await this.#readUpdateExitCode();
			if (exitCode !== null) {
				return exitCode;
			}
			retries--;
		}

		return null;
	}

	async #initialize() {
		await Promise.all([
			this.#loadSetupCompleted(),
			this.#loadUpdate(),
			this.#loadNetworkIdentifier(),
			this.#loadNetworkInterfaces()
		]);
	}

	#loadSetupCompleted() {
		this.setState('setupCompleted', setupStateUtils.isCompleted());
	}

	async #loadUpdate() {
		await this.checkUpdate();
		this.emitUpdateState();
	}

	async #loadRebootRequired() {
		const reasons = [];
		try {
			const running = os.release();
			const flavourOf = (release) => { return release.slice(release.search(/-[a-z]/) + 1); };
			const flavour = flavourOf(running);
			const releases = (await fs.readdir('/boot'))
				.filter((file) => { return file.startsWith('vmlinuz-'); })
				.map((file) => { return file.slice('vmlinuz-'.length); })
				.filter((release) => { return flavourOf(release) === flavour; });
			let installed = running;
			for (const release of releases) {
				const { exitCode } = await execa('dpkg', ['--compare-versions', release, 'gt', installed], { reject: false });
				if (exitCode === 0) {
					installed = release;
				}
			}
			if (installed !== running) {
				reasons.push({ reason: 'kernel', running, installed });
			}
		} catch (error) {
			log.error(error);
		}
		try {
			const { stdout: zfsVersion } = await execa('zfs', ['version', '-j']);
			const { userland, kernel } = JSON.parse(zfsVersion).zfs_version;
			const installed = userland.replace('zfs-', '');
			const running = kernel.replace('zfs-kmod-', '');
			if (installed !== running) {
				reasons.push({ reason: 'zfs', running, installed });
			}
		} catch (error) {
			log.error(error);
		}
		this.setState('rebootRequired', reasons);
		this.emitState('rebootRequired');
		this.eventEmitter.emit('host:rebootRequired:updated', reasons);
		return reasons;
	}

	async #loadNetworkIdentifier() {
		try {
			const osInfo = await si.osInfo();
			try {
				const { stdout: fqdn } = await execa('hostname', ['-f'], { reject: false });
				osInfo.fqdn = fqdn.toString().split(os.EOL)[0];
			} catch (error) {
				osInfo.fqdn = false;
			}
			try {
				const { stdout: domainName } = await execa('hostname', ['-d'], { reject: false });
				osInfo.domainName = domainName.toString().split(os.EOL)[0];
			} catch (error) {
				osInfo.domainName = false;
			}
			this.mergeState('system', { osInfo });
		} catch (error) {
			this.mergeState('system', { osInfo: false });
		}
	}

	async #getInterfaceSpeed(ifname) {
		try {
			let targetInterface = ifname;
			const bondingPath = `${networkUtils.SYS_CLASS_NET}/${ifname}/bonding/active_slave`;
			if (fsSync.existsSync(bondingPath)) { // Check if it's a bond interface
				const activeSlave = await fs.readFile(bondingPath, 'utf8');
				if (activeSlave.trim()) {
					targetInterface = activeSlave.trim();
				}
			}
			const speed = await fs.readFile(`${networkUtils.SYS_CLASS_NET}/${targetInterface}/speed`, 'utf8');
			const speedValue = parseInt(speed.trim(), 10);
			return (isNaN(speedValue) || speedValue < 0) ? 0 : speedValue;
		} catch {
			return 0;
		}
	}

	async #waitForInterfaceSpeed(ifname, timeoutMs = 6000, intervalMs = 500) {
		const start = Date.now();
		while (Date.now() - start < timeoutMs) {
			const speed = await this.#getInterfaceSpeed(ifname);
			if (speed > 0) {
				return speed;
			}
			await new Promise((resolve) => { return setTimeout(resolve, intervalMs); });
		}
		return 0;
	}

	async #loadVirtualIp() {
		try {
			const configuration = await virtualIpUtils.readConfiguration();
			const holding = (configuration?.address ? await virtualIpUtils.isEnabled() : false);
			const { virtualIpHolder } = await DataService.getConfiguration();
			this.mergeState('system', {
				virtualIp: (configuration?.address ? { ...configuration, holding, lastHolderId: (virtualIpHolder ?? null), isVirtualIpMoving: Boolean(this.getPlugin('virtual_ip')?.isVirtualIpMoving()) } : null)
			});
		} catch (error) {
			log.error('Error reading the virtual IP configuration:', error);
		}
	}

	async #loadNetworkInterfaces() {
		try {
			const { stdout: addrOutput } = await execa('ip', ['-j', 'addr', 'show']);
			const { stdout: defaultRoutesOutput } = await execa('ip', ['-j', 'route', 'show', 'default']);
			const networkInterfaces = camelcaseKeys(JSON.parse(addrOutput || '[]'), { deep: true });
			const defaultRoutes = JSON.parse(defaultRoutesOutput || '[]');
			let defaultDev = null;
			let defaultGateway = null;
			if (defaultRoutes.length > 0 && defaultRoutes[0].dev) {
				defaultDev = defaultRoutes[0].dev;
				defaultGateway = defaultRoutes[0].gateway || null;
			}
			for (const iface of networkInterfaces) {
				iface.default = (defaultDev !== null && iface.ifname === defaultDev);
				if (iface.default) {
					iface.gateway = defaultGateway;
					iface.speed = await this.#waitForInterfaceSpeed(iface.ifname);
					iface.dnsServers = await this.#getDnsServers(iface.ifname);
				} else {
					iface.speed = await this.#getInterfaceSpeed(iface.ifname);
				}
			}
			this.mergeState('system', { networkInterfaces });
		} catch (error) {
			this.mergeState('system', { networkInterfaces: false });
		}
	}

	async #getDnsServers(ifname) {
		try {
			const { stdout } = await execa('nmcli', ['-g', 'IP4.DNS', 'device', 'show', ifname]);
			return stdout.split(/[\n|]/).map((dnsServer) => { return dnsServer.trim(); }).filter(Boolean);
		} catch (error) {
			return [];
		}
	}
}

export default () => {
	return new HostModule();
};

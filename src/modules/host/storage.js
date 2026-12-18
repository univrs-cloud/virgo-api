import { promises as fs } from 'fs';
import { execa } from 'execa';
import * as database from '../../database/index.js';
import * as nodeDatabase from '../../database/node.js';
import DataService from '../../database/data_service.js';
import * as topologyUtils from '../../utils/topology.js';
import * as poolUtils from '../../utils/pool.js';
import * as ownerUtils from '../../utils/owner.js';
import { createLog } from '../../utils/log.js';

const log = createLog('host:storage');

const POOL_OPTIONS = ['-o', 'ashift=13', '-o', 'autotrim=on', '-o', 'autoexpand=on', '-O', 'compression=lz4', '-O', 'atime=off'];
// Parents before children: a dataset cannot be created under one that does not exist yet.
const DATASETS = [
	{ name: `${poolUtils.POOL_NAME}/docker`, options: ['-o', 'mountpoint=/var/lib/docker'] },
	{ name: `${poolUtils.POOL_NAME}/containerd`, options: ['-o', 'mountpoint=/var/lib/containerd'] },
	{ name: poolUtils.APPS_DATASET, options: [] },
	{ name: poolUtils.FOLDERS_DATASET, options: [] },
	{ name: poolUtils.BACKUP_DISKS_DATASET, options: ['-o', `mountpoint=${poolUtils.BACKUP_DISKS_DIR}`] },
	{ name: `${poolUtils.POOL_NAME}/downloads`, options: [] }
];
// Stop order; starting walks it backwards so containerd is up before docker wants it.
const DOCKER_UNITS = ['docker.socket', 'docker.service', 'containerd.service'];
// Datasets mount over these, so whatever lives there first has to be moved aside and put back.
const DOCKER_DATA = [
	{ path: '/var/lib/docker', backup: '/var/lib/docker.orig', dataset: `${poolUtils.POOL_NAME}/docker` },
	{ path: '/var/lib/containerd', backup: '/var/lib/containerd.orig', dataset: `${poolUtils.POOL_NAME}/containerd` }
];
const DOCKER_NETWORK = ['--driver=bridge', '--subnet=172.30.0.0/16', '--ip-range=172.30.10.0/24', '--gateway=172.30.0.1', 'virgo'];

let scanning = null;

/** `zpool import` is the only way to see pools that aren't imported yet and it has no JSON output,
 * so its report is parsed by indentation into the shape `zpool status -j` gives an imported pool:
 *
 *    pool: messier
 *      id: 1234567890
 *   state: ONLINE
 *  action: The pool can be imported using its name or numeric identifier.
 *  config:
 *
 *         messier          ONLINE      <- depth 0, the pool itself
 *           mirror-0       ONLINE      <- depth 2, a vdev
 *             nvme-eui.01  ONLINE      <- depth 4, a member drive
 *         logs                         <- depth 0, a class header; cache and spares list bare names
 */
const SECTION_HEADERS = { dedup: 'dedup', special: 'special', logs: 'logs', cache: 'l2cache', spares: 'spares' };

const vdevTypeOf = (name) => {
	const match = /^(mirror|raidz\d?|replacing|spare)(?:-|$)/.exec(name);
	if (!match) {
		return 'disk';
	}

	return match[1].replace(/\d+$/, '');
};

const parseConfig = (lines, poolName) => {
	const pool = {};
	const stack = [];
	let section = null;
	let started = false;
	for (const line of lines) {
		if (!line.trim()) {
			if (started) {
				break;
			}

			continue;
		}

		started = true;
		const depth = line.replace(/^\t/, '').search(/\S/);
		const [name, state] = line.trim().split(/\s+/);
		if (depth === 0 && Object.hasOwn(SECTION_HEADERS, name) && !state) {
			section = SECTION_HEADERS[name];
			pool[section] = {};
			stack.length = 0;
			continue;
		}

		const vdev = { name, vdevType: vdevTypeOf(name), state: (state || null) };
		if (depth === 0 && name === poolName) {
			section = null;
			vdev.vdevType = 'root';
			pool.vdevs = { [name]: vdev };
			stack.length = 0;
			stack.push({ depth, vdev });
			continue;
		}

		while (stack.length > 0 && stack[stack.length - 1].depth >= depth) {
			stack.pop();
		}

		const parent = stack[stack.length - 1]?.vdev;
		if (parent) {
			parent.vdevs = { ...parent.vdevs, [name]: vdev };
		} else if (section) {
			pool[section][name] = vdev;
		}

		stack.push({ depth, vdev });
	}

	return pool;
};

const parseImportablePools = (output) => {
	const blocks = output.split(/^(?=\s*pool:\s)/m).filter((block) => { return /\s*pool:\s/.test(block); });
	return blocks.map((block) => {
		const lines = block.split('\n');
		const field = (name) => {
			return lines.find((line) => { return line.trim().startsWith(`${name}:`); })?.split(':').slice(1).join(':').trim() || null;
		};
		const configIndex = lines.findIndex((line) => { return line.trim().startsWith('config:'); });
		const name = field('pool');
		return {
			name,
			id: field('id'),
			state: field('state'),
			status: field('status'),
			action: field('action'),
			...(configIndex === -1 ? {} : parseConfig(lines.slice(configIndex + 1), name))
		};
	}).filter((pool) => { return Boolean(pool.name); });
};

/** Pools on the drives that aren't imported: what the setup wizard offers to adopt instead of
 * creating a new one. `false` means the scan itself failed, which is not the same as finding none. */
const scanImportablePools = async (module) => {
	if (scanning) {
		await scanning;
		return;
	}

	scanning = (async () => {
		try {
			// Having nothing to offer is a success: zpool exits 0 and reports it in prose, which parses
			// to an empty list. A throw here is a real failure — no zpool, not root, unreadable devices.
			const { stdout: zpoolImport } = await execa('zpool', ['import']);
			module.setState('importable', parseImportablePools(zpoolImport));
		} catch (error) {
			log.error('scanImportablePools:', error);
			module.setState('importable', false);
		}

		module.nsp.emit('host:storage:importable', module.getState('importable'));
		scanning = null;
	})();

	await scanning;
};

const exists = async (path) => {
	try {
		await fs.access(path);
		return true;
	} catch (error) {
		return false;
	}
};

const hasContent = async (path) => {
	try {
		return (await fs.readdir(path)).length > 0;
	} catch (error) {
		return false;
	}
};

const listPools = async () => {
	const { stdout: zpoolList } = await execa('zpool', ['list', '-j']);
	return Object.keys(JSON.parse(zpoolList || '{}')?.pools || {});
};

const listDatasets = async () => {
	const { stdout: zfsList } = await execa('zfs', ['list', '-j', '-o', 'name']);
	return Object.keys(JSON.parse(zfsList || '{}')?.datasets || {});
};

const isDatasetMounted = async (name) => {
	const { stdout: zfsMounted } = await execa('zfs', ['get', '-j', 'mounted', name], { reject: false });
	return JSON.parse(zfsMounted || '{}')?.datasets?.[name]?.properties?.mounted?.value === 'yes';
};

// One transaction per direction: systemd orders the units by their dependencies, where separate
// invocations would race — a socket still up while its service stops just activates it again.
const stopDocker = async () => {
	await execa('systemctl', ['disable', '--now', ...DOCKER_UNITS], { reject: false });
};

const startDocker = async () => {
	await execa('systemctl', ['enable', '--now', ...[...DOCKER_UNITS].reverse()]);
};

/** Moves whatever docker already has on the system disk out of the way, so the datasets can mount
 * over those directories without burying it. */
const backupDockerData = async () => {
	for (const { path, backup } of DOCKER_DATA) {
		if (await exists(backup) || !await hasContent(path)) {
			continue;
		}

		await execa('cp', ['-a', path, backup]);
		await execa('sh', ['-c', `rm -rf ${path}/*`]);
	}
};

/** Decides what the mounted datasets should hold: the backup is copied in only when the pool's own
 * dataset is empty, since a pool that already carries docker data is the reinstall case and wins.
 * Either way the backup is dropped, so a later run never sees a stale one. */
const reconcileDockerData = async () => {
	for (const { path, backup, dataset } of DOCKER_DATA) {
		if (!await exists(backup)) {
			continue;
		}

		if (!await isDatasetMounted(dataset)) {
			await execa('zfs', ['mount', dataset], { reject: false });
			if (!await isDatasetMounted(dataset)) {
				throw new Error(`Cannot restore ${path}: dataset ${dataset} failed to mount.`);
			}
		}

		if (!await hasContent(path)) {
			await execa('sh', ['-c', `cp -a ${backup}/* ${path}/ 2>/dev/null || true`]);
		}

		await execa('rm', ['-rf', backup]);
	}
};

const createDatasets = async () => {
	const existing = await listDatasets();
	for (const dataset of DATASETS) {
		if (existing.includes(dataset.name)) {
			continue;
		}

		await execa('zfs', ['create', ...dataset.options, dataset.name]);
	}
};

const createDockerNetwork = async () => {
	// Inspecting a network that is not there exits non-zero, which is the answer, not a failure.
	const { stdout: dockerNetwork } = await execa('docker', ['network', 'inspect', 'virgo', '--format', 'json'], { reject: false });
	const network = JSON.parse(dockerNetwork || '[]');
	if (Array.isArray(network) && network.length > 0) {
		return;
	}

	await execa('docker', ['network', 'create', ...DOCKER_NETWORK]);
};

const createDirectories = async () => {
	for (const directory of [poolUtils.SHARES_CONFIG_DIR, poolUtils.NODE_CONFIG_DIR, `${poolUtils.CONFIG_ASSETS_DIR}/apps`, `${poolUtils.CONFIG_ASSETS_DIR}/shortcuts`]) {
		await fs.mkdir(directory, { recursive: true });
	}

	const allConf = `${poolUtils.SHARES_CONFIG_DIR}/all.conf`;
	if (!await exists(allConf)) {
		await fs.writeFile(allConf, `${poolUtils.SHARE_FILES.map((name) => { return `include = ${poolUtils.SHARES_CONFIG_DIR}/${name}`; }).join('\n')}\n`, 'utf8');
	}

	for (const name of poolUtils.SHARE_FILES) {
		const file = `${poolUtils.SHARES_CONFIG_DIR}/${name}`;
		if (!await exists(file)) {
			await fs.writeFile(file, '', 'utf8');
		}
	}

	await execa('chown', [ownerUtils.OWNER, '/downloads'], { reject: false });
	for (const directory of [poolUtils.APPS_DIR, poolUtils.SHARES_CONFIG_DIR, poolUtils.NODE_CONFIG_DIR]) {
		await execa('chown', ['-R', ownerUtils.OWNER, directory], { reject: false });
	}

	await fs.chmod(poolUtils.NODE_CONFIG_DIR, 0o700);
};

/** Everything the pool needs before anything can be installed on it. Each part checks its own work
 * first, so a job that failed halfway can be run again. */
const prepare = async (job, module) => {
	await module.updateJobProgress(job, 'Creating datasets...');
	await createDatasets();
	await module.updateJobProgress(job, 'Preparing Docker data...');
	await reconcileDockerData();
	await module.updateJobProgress(job, 'Starting Docker...');
	await startDocker();
	await module.updateJobProgress(job, 'Creating Docker network...');
	await createDockerNetwork();
	await module.updateJobProgress(job, 'Creating directories...');
	await createDirectories();
	// The service booted without a pool to keep its database on, so it takes the one just prepared.
	await module.updateJobProgress(job, 'Opening the database...');
	await database.open();
	await nodeDatabase.open();
	await DataService.initialize();
	await module.getPlugin('virtual_ip')?.adoptEnvironmentConfiguration();
	// Everything these modules read lives on the pool and was unreachable when they started, so they
	// are told to look again: an imported pool arrives with apps, shortcuts, shares and an enrolment
	// already in it, and samba was configured before its share files existed.
	module.eventEmitter.emit('host:storage:fetch');
	module.eventEmitter.emit('configuration:updated');
	module.eventEmitter.emit('configuration:location:updated');
	module.eventEmitter.emit('configured:updated');
	module.eventEmitter.emit('host:network:virtualIp:updated');
	module.eventEmitter.emit('host:storage:prepared');
	await execa('smbcontrol', ['all', 'reload-config'], { reject: false });
	module.eventEmitter.emit('shares:updated');
	await scanImportablePools(module);
};

/** A pool is built from the identifier the drive list reports: a `/dev/disk/by-id` alias where the
 * drive has one, and its device path where it does not. Both are taken as given, so both are checked
 * against the drive list rather than trusted from the browser. */
const resolveDrives = async (ids, drives) => {
	for (const id of ids) {
		const drive = drives.find((entry) => { return entry.id === id; });
		if (!drive) {
			throw new Error(`${id} is not an available drive.`);
		}

		if (!await exists(drive.path)) {
			throw new Error(`Drive ${id} is no longer attached.`);
		}
	}

	return ids;
};

const importPool = async (job, module) => {
	if ((await listPools()).includes(poolUtils.POOL_NAME)) {
		throw new Error(`Pool ${poolUtils.POOL_NAME} is already imported.`);
	}

	// The import auto-mounts its datasets over the live docker directories, so docker has to be down
	// and its data set aside before it happens.
	await module.updateJobProgress(job, 'Stopping Docker...');
	await stopDocker();
	await backupDockerData();
	await module.updateJobProgress(job, `Importing pool ${poolUtils.POOL_NAME}...`);
	await execa('zpool', ['import', '-f', poolUtils.POOL_NAME]);
	await prepare(job, module);
	return `Pool ${poolUtils.POOL_NAME} imported.`;
};

const createPool = async (job, module) => {
	const { config } = job.data;
	if ((await listPools()).includes(poolUtils.POOL_NAME)) {
		throw new Error(`Pool ${poolUtils.POOL_NAME} already exists.`);
	}

	const available = (module.getState('drives') || []).filter((drive) => { return !drive.system; });
	const selected = available.filter((drive) => { return (config?.drives || []).includes(drive.id); });
	const topology = topologyUtils.getTopology(selected, config?.media, config?.type, config?.width);
	if (!topology) {
		throw new Error(`${config?.type || 'No'} redundancy is not supported by ${selected.length} drives of this size.`);
	}

	const drives = await resolveDrives(topology.drives, available);
	await module.updateJobProgress(job, 'Stopping Docker...');
	await stopDocker();
	await backupDockerData();
	await module.updateJobProgress(job, `Creating pool ${poolUtils.POOL_NAME}...`);
	// -f because the wizard offers this as the deliberate "start over" path: whatever labels these
	// drives carry, including an older pool the user chose not to import, are being replaced.
	await execa('zpool', ['create', '-f', poolUtils.POOL_NAME, ...topologyUtils.getVdevArguments(topology, drives), ...POOL_OPTIONS]);
	await prepare(job, module);
	return `Pool ${poolUtils.POOL_NAME} created.`;
};

const expandPool = async (job, module) => {
	const { config } = job.data;
	await module.getPlugin('polling')?.refreshStorage(module);
	const pool = (module.getState('storage') || []).find((entry) => { return entry.name?.toLowerCase() === config?.name?.toLowerCase(); });
	const groups = (pool?.expansion?.groups || []);
	if (groups.length === 0) {
		throw new Error(`Pool ${config?.name} can't be expanded.`);
	}

	const ids = groups.flatMap((group) => { return group.drives; });
	if (ids.join('\n').toLowerCase() !== (config?.drives || []).join('\n').toLowerCase()) {
		throw new Error('The unused drives changed. Open Expand pool again to review them.');
	}

	const drives = (module.getState('drives') || []);
	const keyword = (pool.expansion.type === 'stripe' ? [] : [pool.expansion.type]);
	const vdevs = [];
	for (const group of groups) {
		vdevs.push(...keyword, ...await resolveDrives(group.drives, drives));
	}

	await module.updateJobProgress(job, `Expanding pool ${pool.name}...`);
	await execa('zpool', ['add', '-f', pool.name, ...vdevs]);
	module.eventEmitter.emit('host:storage:fetch');
	return `Pool ${pool.name} expanded.`;
};

const replaceDrive = async (job, module) => {
	const { config } = job.data;
	await module.getPlugin('polling')?.refreshStorage(module);
	const pool = (module.getState('storage') || []).find((entry) => { return entry.name?.toLowerCase() === config?.name?.toLowerCase(); });
	const replacement = (pool?.replacements || []).find((entry) => { return entry.name?.toLowerCase() === config?.old?.toLowerCase(); });
	const drives = (module.getState('drives') || []);
	const label = (id) => { return (drives.find((drive) => { return [drive.id, ...(drive.ids || [])].some((name) => { return name?.toLowerCase() === id?.toLowerCase(); }); })?.name || id); };
	if (!replacement || replacement.reason) {
		throw new Error(`${label(config?.old)} can't be replaced right now.`);
	}

	if (!replacement.candidates.some((id) => { return id.toLowerCase() === config?.new?.toLowerCase(); })) {
		throw new Error(`${label(config?.new)} is no longer available.`);
	}

	const [newId] = await resolveDrives([config.new], drives);
	await module.updateJobProgress(job, `Replacing ${label(replacement.name)} with ${label(newId)}...`);
	await execa('zpool', ['set', 'autoexpand=on', pool.name]);
	await execa('zpool', ['replace', '-f', pool.name, replacement.name, newId]);
	module.eventEmitter.emit('host:storage:fetch');
	return `Replacing ${label(replacement.name)} with ${label(newId)}. The pool is copying its data onto the new drive.`;
};

const register = (module) => {
	scanImportablePools(module);
};

export default {
	name: 'storage',
	register,
	commands: {
		// Drives can settle after boot and disks get plugged in mid-wizard, so the answer is re-taken
		// on request rather than trusting the one from startup.
		'host:storage:importable:fetch': { handler: (config, socket, module) => { scanImportablePools(module); } },
		'host:storage:pool:import': { job: 'host:storage:pool:import' },
		'host:storage:pool:create': { job: 'host:storage:pool:create' },
		'host:storage:pool:expand': { job: 'host:storage:pool:expand' },
		'host:storage:pool:replace': { job: 'host:storage:pool:replace' }
	},
	jobs: {
		'host:storage:pool:import': importPool,
		'host:storage:pool:create': createPool,
		'host:storage:pool:expand': expandPool,
		'host:storage:pool:replace': replaceDrive
	}
};

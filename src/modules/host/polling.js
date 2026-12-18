import path from 'path';
import { promises as fs } from 'fs';
import { execa } from 'execa';
import si from 'systeminformation';
import camelcaseKeys from 'camelcase-keys';
import { CronExpressionParser } from 'cron-parser';
import DataService from '../../database/data_service.js';
import * as certificateUtils from '../../utils/certificate.js';
import * as setupStateUtils from '../../utils/setup_state.js';
import * as topologyUtils from '../../utils/topology.js';
import { createLog } from '../../utils/log.js';

const log = createLog('host:polling');

const BY_ID_DIR = '/dev/disk/by-id';
const ID_PREFIXES = ['nvme-eui.', 'wwn-', 'ata-', 'scsi-', 'virtio-'];
const SYSTEM_MOUNTPOINTS = ['/', '[SWAP]'];
// Memory-backed block devices. lsblk types these as disks, and a zram holding no swap looks like an
// empty drive, so nothing but the name tells them apart from something a pool can be built on.
const VOLATILE_DEVICE = /^(?:zram|ram)\d+$/;
const CERTIFICATE_INTERVAL_MS = 10000;
const SCRUB_CRON_FILE = '/etc/cron.d/zfsutils-linux';
const SCRUB_SCRIPT = '/usr/lib/zfs-linux/scrub';
const SCRUB_PROPERTY = 'org.debian:periodic-scrub';
const SCRUB_PROPERTY_ENABLED = ['-', 'auto', 'enable'];
const SCRUB_WEEKDAY_TEST = /date \+\\?%w\)\s+-eq\s+([0-7])/;
const SCRUB_MAX_LOOKAHEAD = 1000;
const KELVIN_OFFSET = 273;
const DEFAULT_TEMPERATURE_THRESHOLD = 99;
const ATA_PREFAIL_ATTRIBUTES = new Map([
	[5, 'reallocated sectors'],
	[187, 'uncorrectable errors reported'],
	[188, 'command timeouts'],
	[197, 'sectors pending reallocation'],
	[198, 'offline uncorrectable sectors']
]);
const NVME_CRITICAL_WARNINGS = new Map([
	['spare_below_threshold', 'spare capacity below threshold'],
	['temperature_above_or_below_threshold', 'temperature out of range'],
	['reliability_degraded', 'reliability degraded'],
	['media_read_only', 'media switched to read-only'],
	['volatile_memory_backup_failed', 'volatile memory backup failed'],
	['persistent_memory_region_unreliable', 'persistent memory region unreliable']
]);
const WEAR_WARNING_PERCENT = 80;
const WEAR_CRITICAL_PERCENT = 90;
const HEALTH_CRITICAL = 'critical';
const HEALTH_WARNING = 'warning';
const POOL_SECTIONS = ['vdevs', 'dedup', 'special', 'logs', 'l2cache', 'spares'];
const RAIDZ_NAME = /^raidz(\d)-/;
const SALVAGEABLE_POOL_STATES = ['online', 'degraded'];
const FAILED_DRIVE_STATES = ['faulted', 'unavail', 'removed', 'offline'];
const FAILING_DRIVE_HEALTH = [HEALTH_CRITICAL, HEALTH_WARNING];
const REPLACING_VDEV_TYPES = ['replacing', 'spare'];
let certificatePoll = null;

const parseJson = (stdout) => {
	try {
		return JSON.parse(stdout || '{}');
	} catch (error) {
		return {};
	}
};

/** Maps each drive's controller device to every `/dev/disk/by-id` alias pointing at it. Device names
 * are assigned in probe order and can move between boots, so these are the identifiers anything
 * pointing at a specific drive — zpool above all — has to use, and a pool records whichever alias it
 * was created with (`wwn-*` and `ata-*` for SATA, `nvme-eui.*` for NVMe). */
const getDriveIds = async () => {
	const ids = {};
	try {
		for (const entry of await fs.readdir(BY_ID_DIR)) {
			if (entry.includes('-part')) {
				continue;
			}

			const device = await fs.realpath(path.join(BY_ID_DIR, entry));
			ids[device] = [...(ids[device] || []), entry];
		}
	} catch (error) {
		log.error('getDriveIds:', error);
	}

	return ids;
};

/** A pool member has to be named by something that survives a reboot. Device names are assigned in
 * probe order, so a `/dev/disk/by-id` alias is used wherever the drive has one; a virtual disk with
 * no serial has none, and its device path is all there is to name it by. */
const getPreferredId = (aliases, devicePath) => {
	for (const prefix of ID_PREFIXES) {
		const alias = aliases.find((entry) => { return entry.startsWith(prefix); });
		if (alias) {
			return alias;
		}
	}

	return aliases[0] || devicePath;
};

const isSystemMountpoint = (mountpoint) => {
	return Boolean(mountpoint) && (SYSTEM_MOUNTPOINTS.includes(mountpoint) || mountpoint.startsWith('/boot'));
};

/** Whether the system lives on this disk, asked of the whole tree: the root and boot filesystems sit
 * on partitions, so the disk carrying them only shows it through its children. */
const isSystemDevice = (device) => {
	if ((device.mountpoints || [device.mountpoint]).some(isSystemMountpoint)) {
		return true;
	}

	return (device.children || []).some(isSystemDevice);
};

const listBlockDevices = async () => {
	try {
		const { stdout } = await execa('lsblk', ['-J', '-b', '-o', 'NAME,PATH,TYPE,SIZE,RM,RO,ROTA,MODEL,SERIAL,MOUNTPOINTS']);
		return JSON.parse(stdout || '{}').blockdevices || [];
	} catch (error) {
		log.error('listBlockDevices:', error);
		return [];
	}
};

const getAttributeLabel = (attribute) => {
	const known = ATA_PREFAIL_ATTRIBUTES.get(attribute?.id);
	if (known) {
		return known;
	}

	if (attribute?.name) {
		return attribute.name.replace(/_/g, ' ').toLowerCase();
	}

	return `attribute ${attribute?.id}`;
};

const getNvmeProblems = (smart) => {
	const problems = [];
	const log = smart?.nvme_smart_health_information_log;
	const warnings = smart?.smart_status?.nvme;
	if (!log) {
		return problems;
	}

	const spareBelowThreshold = (Number.isFinite(log.available_spare) && Number.isFinite(log.available_spare_threshold) && log.available_spare <= log.available_spare_threshold);
	if (spareBelowThreshold) {
		problems.push({ severity: HEALTH_CRITICAL, text: `spare capacity down to ${log.available_spare}%` });
	}

	for (const [key, label] of NVME_CRITICAL_WARNINGS) {
		if (warnings?.[key] && !(key === 'spare_below_threshold' && spareBelowThreshold)) {
			problems.push({ severity: HEALTH_CRITICAL, text: label });
		}
	}

	if (Number.isFinite(log.percentage_used) && log.percentage_used >= WEAR_WARNING_PERCENT) {
		const severity = (log.percentage_used >= WEAR_CRITICAL_PERCENT ? HEALTH_CRITICAL : HEALTH_WARNING);
		problems.push({ severity, text: `${log.percentage_used}% of rated endurance used` });
	}

	if (Number.isFinite(log.media_errors) && log.media_errors > 0) {
		problems.push({ severity: HEALTH_WARNING, text: `${log.media_errors} media errors` });
	}

	return problems;
};

const getAtaProblems = (smart) => {
	const problems = [];
	const table = smart?.ata_smart_attributes?.table;
	if (!Array.isArray(table)) {
		return problems;
	}

	for (const attribute of table) {
		const whenFailed = attribute?.when_failed;
		const label = getAttributeLabel(attribute);
		if (whenFailed === 'now') {
			problems.push({ severity: HEALTH_CRITICAL, text: `${label} failing now` });
			continue;
		}

		if (whenFailed) {
			problems.push({ severity: HEALTH_WARNING, text: `${label} failed in the past` });
			continue;
		}

		const raw = attribute?.raw?.value;
		if (ATA_PREFAIL_ATTRIBUTES.has(attribute?.id) && Number.isFinite(raw) && raw > 0) {
			problems.push({ severity: HEALTH_WARNING, text: `${raw} ${label}` });
		}
	}

	return problems;
};

const getHealthMessage = (problems) => {
	const text = problems.map((problem) => { return problem.text; }).join(', ');
	return text.charAt(0).toUpperCase() + text.slice(1);
};

const getDriveHealth = (smart) => {
	const passed = smart?.smart_status?.passed;
	const problems = [...getNvmeProblems(smart), ...getAtaProblems(smart)];
	if (passed === false) {
		problems.unshift({ severity: HEALTH_CRITICAL, text: 'SMART self-assessment failed' });
	}

	if (problems.length > 0) {
		const isCritical = problems.some((problem) => { return problem.severity === HEALTH_CRITICAL; });
		return {
			status: (isCritical ? HEALTH_CRITICAL : HEALTH_WARNING),
			problems: problems.map((problem) => { return problem.text; }),
			message: getHealthMessage(problems)
		};
	}

	if (typeof passed === 'boolean') {
		return { status: 'ok', problems: [], message: null };
	}

	const readable = Boolean(smart?.ata_smart_attributes?.table?.length) || Boolean(smart?.nvme_smart_health_information_log);
	const failed = (smart?.smartctl?.messages || []).some((message) => { return message?.severity === 'error'; });
	return { status: (!readable && failed ? 'unsupported' : 'unknown'), problems: [], message: null };
};

const getDriveType = (device) => {
	if (device.name.startsWith('nvme')) {
		return 'nvme';
	}

	return (device.rota ? 'hdd' : 'ssd');
};

const isSystemDisk = (device) => {
	return device.type === 'disk' && !VOLATILE_DEVICE.test(device.name) && isSystemDevice(device);
};

const readSystemDrive = async (device) => {
	if (!device) {
		return null;
	}

	try {
		const { stdout } = await execa('smartctl', ['-a', '-j', device.path], { reject: false });
		const smart = parseJson(stdout);
		const size = Number(device.size) || smart?.user_capacity?.bytes || null;
		return {
			name: device.name,
			path: device.path,
			type: getDriveType(device),
			system: true,
			model: (smart?.model_name || device.model || null),
			serialNumber: (smart?.serial_number || device.serial || null),
			size,
			capacity: (smart?.user_capacity || { bytes: size }),
			temperature: smart?.temperature?.current,
			health: getDriveHealth(smart)
		};
	} catch (error) {
		log.error('readSystemDrive:', error);
		return null;
	}
};

const getDiskNames = (vdevs) => {
	return Object.values(vdevs || {}).flatMap((vdev) => {
		return (vdev?.vdevType === 'disk' ? [vdev.name] : getDiskNames(vdev?.vdevs));
	}).filter(Boolean).map((name) => { return name.toLowerCase(); });
};

const getPoolDiskNames = (pool) => {
	return POOL_SECTIONS.flatMap((section) => { return getDiskNames(pool?.[section]); });
};

const getDriveNames = (drive) => {
	return [drive.id, drive.path, drive.name, ...(drive.ids || [])].filter(Boolean).map((name) => { return name.toLowerCase(); });
};

const getVdevLayout = (vdev) => {
	const width = Object.keys(vdev?.vdevs || {}).length;
	if (vdev?.vdevType === 'disk') {
		return { type: 'stripe', width: 1, parity: 0 };
	}

	if (vdev?.vdevType === 'mirror') {
		return { type: 'mirror', width, parity: width - 1 };
	}

	const raidz = RAIDZ_NAME.exec(vdev?.name || '');
	if (vdev?.vdevType === 'raidz' && raidz) {
		return { type: `raidz${raidz[1]}`, width, parity: Number(raidz[1]) };
	}

	return null;
};

const getExpansion = (pool, drives, usedNames) => {
	if (pool.properties?.health?.value?.toLowerCase() !== 'online') {
		return { reason: 'health' };
	}

	const vdevs = Object.values(pool.vdevs?.[pool.name]?.vdevs || {});
	const layouts = vdevs.map(getVdevLayout);
	const layout = layouts[0];
	if (!layout || layouts.some((entry) => { return !entry || entry.type !== layout.type || entry.width !== layout.width; })) {
		return { reason: 'layout' };
	}

	const findDrive = (name) => {
		return drives.find((drive) => { return getDriveNames(drive).includes(name); });
	};
	const members = getDiskNames(pool.vdevs).map(findDrive);
	if (members.length === 0 || members.some((drive) => { return !drive?.size; })) {
		return { ...layout, reason: 'members' };
	}

	const media = [...new Set(members.map((drive) => { return drive.type; }))];
	if (media.length !== 1) {
		return { ...layout, reason: 'media' };
	}

	const minSize = Math.min(...members.map((drive) => { return drive.size; }));
	const getGroupBytes = (groupDrives) => {
		return (layout.type === 'mirror' ? 1 : layout.width) * Math.min(...groupDrives.map((drive) => { return drive.size; }));
	};
	const rawBytes = vdevs.reduce((sum, vdev) => { return sum + getGroupBytes(getDiskNames({ [vdev.name]: vdev }).map(findDrive)); }, 0);
	const sizeRatio = Math.min((pool.properties?.size?.value || rawBytes) / rawBytes, 1);
	const candidates = drives
		.filter((drive) => {
			return !drive.system && drive.type === media[0] && drive.size >= minSize && !getDriveNames(drive).some((name) => { return usedNames.has(name); });
		})
		.sort((a, b) => { return (a.size - b.size) || a.name.localeCompare(b.name); });
	const groupCount = Math.floor(candidates.length / layout.width);
	const groups = Array.from({ length: groupCount }, (value, index) => {
		const groupDrives = candidates.slice(index * layout.width, (index + 1) * layout.width);
		return {
			drives: groupDrives.map((drive) => { return drive.id; }),
			capacityBytes: Math.floor(getGroupBytes(groupDrives) * sizeRatio)
		};
	});
	return {
		...layout,
		media: media[0],
		minSize,
		available: candidates.length,
		groups,
		unused: candidates.slice(groupCount * layout.width).map((drive) => { return drive.id; }),
		reason: (groupCount > 0 ? null : 'drives')
	};
};

const getDataLeaves = (vdevs, parent = null) => {
	return Object.values(vdevs || {}).flatMap((vdev) => {
		return (vdev?.vdevType === 'disk' ? [{ vdev, parent }] : getDataLeaves(vdev?.vdevs, vdev));
	});
};

const hasVdevType = (vdevs, types) => {
	return Object.values(vdevs || {}).some((vdev) => { return types.includes(vdev?.vdevType) || hasVdevType(vdev?.vdevs, types); });
};

const getHealthyReason = (pool, isReplacing, hasUnhealthy) => {
	if (pool.properties?.health?.value?.toLowerCase() !== 'online') {
		return 'degraded';
	}

	if (hasUnhealthy) {
		return 'unhealthy';
	}

	if (isReplacing) {
		return 'replacing-other';
	}

	if (pool.scanStats?.state?.toLowerCase() === 'scanning') {
		return (pool.scanStats?.function?.toLowerCase() === 'resilver' ? 'resilvering' : 'scrubbing');
	}

	return null;
};

const getReplacements = (pool, drives, usedNames) => {
	const dataVdevs = pool.vdevs?.[pool.name]?.vdevs;
	const isSalvageable = SALVAGEABLE_POOL_STATES.includes(pool.properties?.health?.value?.toLowerCase());
	const findDrive = (name) => {
		return drives.find((drive) => { return getDriveNames(drive).includes(name.toLowerCase()); });
	};
	const isUnhealthy = ({ vdev }) => {
		return FAILED_DRIVE_STATES.includes(vdev.state?.toLowerCase()) || FAILING_DRIVE_HEALTH.includes(findDrive(vdev.name)?.health?.status?.toLowerCase());
	};
	const leaves = getDataLeaves(dataVdevs);
	const healthyReason = getHealthyReason(pool, hasVdevType(dataVdevs, REPLACING_VDEV_TYPES), leaves.some(isUnhealthy));
	const poolMedia = [...new Set(getDiskNames(dataVdevs).map(findDrive).filter(Boolean).map((drive) => { return drive.type; }))];
	const freeDrives = drives
		.filter((drive) => { return !drive.system && !getDriveNames(drive).some((name) => { return usedNames.has(name); }); })
		.sort((a, b) => { return (a.size - b.size) || a.name.localeCompare(b.name); });
	return leaves.map(({ vdev, parent }) => {
		const drive = findDrive(vdev.name);
		const isFailed = FAILED_DRIVE_STATES.includes(vdev.state?.toLowerCase());
		const isFailing = FAILING_DRIVE_HEALTH.includes(drive?.health?.status?.toLowerCase());
		const kind = (isFailed ? 'failed' : (isFailing ? 'failing' : 'healthy'));
		const size = (drive?.size || vdev.physSpace || vdev.repDevSize || null);
		const media = (drive?.type || (poolMedia.length === 1 ? poolMedia[0] : null));
		const replacement = { name: vdev.name, kind, size, media, candidates: [], reason: null };
		if (!isSalvageable) {
			return { ...replacement, reason: 'health' };
		}

		if (REPLACING_VDEV_TYPES.includes(parent?.vdevType)) {
			return { ...replacement, reason: 'replacing' };
		}

		if (kind === 'healthy' && healthyReason) {
			return { ...replacement, reason: healthyReason };
		}

		if (!size || !media) {
			return { ...replacement, reason: 'members' };
		}

		const candidates = freeDrives.filter((candidate) => { return candidate.type === media && candidate.size >= size; });
		return { ...replacement, candidates: candidates.map((candidate) => { return candidate.id; }), reason: (candidates.length > 0 ? null : 'drives') };
	});
};

const addPoolActions = (module) => {
	const storage = module.getState('storage');
	const drives = module.getState('drives');
	if (!Array.isArray(storage) || !Array.isArray(drives)) {
		return false;
	}

	const importable = module.getState('importable');
	const usedNames = new Set([...storage, ...(Array.isArray(importable) ? importable : [])].flatMap(getPoolDiskNames));
	module.setState('storage', storage.map((pool) => {
		return (pool.vdevs ? { ...pool, expansion: getExpansion(pool, drives, usedNames), replacements: getReplacements(pool, drives, usedNames) } : pool);
	}));
	return true;
};

const getDrives = async (module) => {
	try {
		const driveIds = await getDriveIds();
		const blockDevices = await listBlockDevices();
		const devices = blockDevices.filter((device) => {
			return device.type === 'disk' && !device.rm && !device.ro && !VOLATILE_DEVICE.test(device.name) && !isSystemDevice(device);
		});
		const drives = await Promise.all(devices.map(async (device) => {
			const isNvme = device.name.startsWith('nvme');
			const [{ stdout: smartctl }, { stdout: nvme }] = await Promise.all([
				execa('smartctl', ['-a', '-j', device.path], { reject: false }),
				(isNvme ? execa('nvme', ['id-ctrl', '-o', 'json', device.path], { reject: false }) : { stdout: '' })
			]);
			const drive = parseJson(smartctl);
			const limits = parseJson(nvme);
			const aliases = (driveIds[device.path] || []);
			const size = Number(device.size) || drive?.user_capacity?.bytes || null;
			return {
				name: device.name,
				path: device.path,
				type: getDriveType(device),
				id: getPreferredId(aliases, device.path),
				ids: aliases,
				model: (drive?.model_name || device.model || null),
				serialNumber: (drive?.serial_number || device.serial || null),
				size,
				capacity: (drive?.user_capacity || { bytes: size }),
				temperature: drive?.temperature?.current,
				temperatureWarningThreshold: (Number.isFinite(limits?.wctemp) ? limits.wctemp - KELVIN_OFFSET : DEFAULT_TEMPERATURE_THRESHOLD),
				temperatureCriticalThreshold: (Number.isFinite(limits?.cctemp) ? limits.cctemp - KELVIN_OFFSET : DEFAULT_TEMPERATURE_THRESHOLD),
				health: getDriveHealth(drive)
			};
		}));
		const systemDrive = await readSystemDrive(blockDevices.find(isSystemDisk));
		module.setState('drives', (systemDrive ? [...drives, systemDrive] : drives));
	} catch (error) {
		log.error('getDrives:', error);
		module.setState('drives', false);
	}

	module.setState('topologies', topologyUtils.getTopologies(module.getState('drives') || []));
	module.emitChanged('host:drives', module.getState('drives'));
	module.emitChanged('host:storage:topologies', module.getState('topologies'));
	if (addPoolActions(module)) {
		module.emitChanged('host:storage', module.getState('storage'));
	}
};

;

const getNextScrub = async () => {
	try {
		await fs.access(SCRUB_SCRIPT, fs.constants.X_OK);
		const cron = await fs.readFile(SCRUB_CRON_FILE, 'utf8');
		const line = cron.split('\n').find((line) => { return !line.trim().startsWith('#') && line.includes(SCRUB_SCRIPT); });
		if (!line) {
			return null;
		}

		const schedule = line.trim().split(/\s+/).slice(0, 5).join(' ');
		const weekdayTest = SCRUB_WEEKDAY_TEST.exec(line);
		const weekday = (weekdayTest ? Number(weekdayTest[1]) % 7 : null);
		const runs = CronExpressionParser.parse(schedule);
		for (let i = 0; i < SCRUB_MAX_LOOKAHEAD; i++) {
			const run = runs.next().toDate();
			if (weekday === null || run.getDay() === weekday) {
				return run.toISOString();
			}
		}
	} catch (error) {
		if (error?.code !== 'ENOENT') {
			log.error('getNextScrub:', error);
		}
	}
	return null;
};

const getScrubProperties = async (names) => {
	if (names.length === 0) {
		return {};
	}

	const { stdout: zfsGet } = await execa('zfs', ['get', '-j', SCRUB_PROPERTY, ...names], { reject: false });
	return Object.fromEntries(Object.values(JSON.parse(zfsGet || '{}')?.datasets || {}).map((dataset) => { return [dataset.name, dataset.properties?.[SCRUB_PROPERTY]?.value]; }));
};

const getStorage = async (module) => {
	try {
		const [{ stdout: zpoolList }, { stdout: zpoolStatus }, { stdout: zfsList }] = await Promise.all([
			execa('zpool', ['list', '-j', '--json-int']).catch(() => ({ stdout: '{"pools":{}}' })),
			execa('zpool', ['status', '-j', '--json-int']).catch(() => ({ stdout: '{"pools":{}}' })),
			execa('zfs', ['list', '-o', 'usedbydataset,usedbysnapshots,used,logicalused', '-r', '-j', '--json-int']).catch(() => ({ stdout: '{"datasets":{}}' }))
		]);
		const pools = JSON.parse(zpoolList || '{}')?.pools || {};
		const statuses = JSON.parse(zpoolStatus || '{}')?.pools || {};
		const datasets = JSON.parse(zfsList || '{}')?.datasets || {};
		const [nextScrub, scrubProperties] = await Promise.all([
			getNextScrub(),
			getScrubProperties(Object.keys(pools))
		]);
		let storage = [];
		for (const pool of Object.values(pools)) {
			const poolDatasets = Object.values(datasets).filter((dataset) => {
				return dataset?.name === pool?.name || dataset?.name?.startsWith(`${pool?.name}/`);
			});
			const datasetsSize = poolDatasets.reduce((sum, dataset) => {
				return sum + (dataset?.properties?.usedbydataset?.value || 0);
			}, 0);
			const snapshotsSize = poolDatasets.reduce((sum, dataset) => {
				return sum + (dataset?.properties?.usedbysnapshots?.value || 0);
			}, 0);
			const rootDataset = poolDatasets.find((dataset) => { return dataset?.name === pool?.name; });
			const used = (rootDataset?.properties?.used?.value || 0);
			const logicalUsed = (rootDataset?.properties?.logicalused?.value || 0);
			pool.properties.usedbydatasets = { value: datasetsSize };
			pool.properties.usedbysnapshots = { value: snapshotsSize };
			pool.properties.logicalused = { value: logicalUsed };
			pool.properties.compressratio = { value: (used > 0 ? logicalUsed / used : 1) };
			pool.properties.savedbycompression = { value: Math.max(logicalUsed - used, 0) };
			const isScrubbed = (pool?.properties?.health?.value?.toLowerCase() === 'online' && SCRUB_PROPERTY_ENABLED.includes(scrubProperties[pool.name]?.toLowerCase()));
			storage.push({ ...pool, ...statuses[pool.name], nextScrub: (isScrubbed ? nextScrub : null) });
		}
		const filesystems = await si.fsSize();
		const filesystem = filesystems.find((filesystem) => { return filesystem.mount === '/'; });
		if (filesystem) {
			const pool = {
				name: 'system',
				properties: {
					health: {
						value: 'ONLINE'
					},
					size: {
						value: filesystem?.size
					},
					allocated: {
						value: filesystem?.used
					},
					free: {
						value: filesystem?.available
					},
					capacity: {
						value: filesystem?.use
					}
				}
			}
			storage.push(pool);
		}
		storage = camelcaseKeys(storage, { deep: true });
		module.setState('storage', storage);
		addPoolActions(module);
	} catch (error) {
		log.error('getStorage:', error);
		module.setState('storage', false);
	}
	module.emitChanged('host:storage', module.getState('storage'));
	module.eventEmitter.emit('host:storage:updated', module.getState('storage'));
};

const broadcastStorage = async (module) => {
	await Promise.all([
		getDrives(module),
		getStorage(module)
	]);
	module.emitState('drives');
	module.emitState('storage');
};

const getTime = async (module) => {
	try {
		const time = await si.time();
		module.setState('time', time);
	} catch (error) {
		log.error('getTime:', error);
		module.setState('time', false);
	}
	module.nsp.emit('host:time', module.getState('time'));
};

const getCertificate = async (module) => {
	const state = await certificateUtils.read();
	module.setState('certificate', state);
	module.emitChanged('host:certificate', state);
	if (state?.status?.toLowerCase() === 'issued' || setupStateUtils.isCompleted()) {
		certificatePoll?.stop();
	}
};

const startCertificatePoll = (module) => {
	certificatePoll = certificatePoll || module.registerPoller(getCertificate, CERTIFICATE_INTERVAL_MS);
	certificatePoll.start();
};

const resumeCertificatePoll = async (module) => {
	if (!setupStateUtils.isCompleted() && await DataService.getApplication('traefik')) {
		startCertificatePoll(module);
	}
};

const register = (module) => {
	if (setupStateUtils.isCompleted()) {
		getCertificate(module);
	}
	resumeCertificatePoll(module)
		.catch((error) => { log.error('resumeCertificatePoll:', error); });
	module.eventEmitter.on('host:storage:fetch', () => {
		getStorage(module);
		resumeCertificatePoll(module)
			.catch((error) => { log.error('resumeCertificatePoll:', error); });
	});
	module.eventEmitter.on('app:installed', ({ name } = {}) => {
		if (name !== 'traefik') {
			return;
		}

		if (setupStateUtils.isCompleted()) {
			getCertificate(module);
			return;
		}

		startCertificatePoll(module);
	});
};

export default {
	name: 'polling',
	register,
	commands: {
		'host:storage:fetch': { handler: (config, socket, module) => { return broadcastStorage(module); } }
	},
	refreshStorage: getStorage,
	pollers: [
		{ run: getDrives, interval: 60000 },
		{ run: getStorage, interval: 60000, name: 'storage' },
		{ run: getTime, interval: 60000 }
	]
};

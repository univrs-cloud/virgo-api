import crypto from 'crypto';
import fs from 'fs/promises';
import path from 'path';
import { execa } from 'execa';
import ini from 'ini';
import BaseModule from '../base.js';
import BackupDisk from '../../utils/backup_disk.js';
import * as sanoidUtils from '../../utils/sanoid.js';
import * as poolUtils from '../../utils/pool.js';
import { createLog } from '../../utils/log.js';

const log = createLog('share');

class ShareModule extends BaseModule {
	#configurationFiles = [
		'/etc/samba/smb.conf',
		poolUtils.SHARES_CONFIG_DIR
	];
	#foldersConf = `${poolUtils.SHARES_CONFIG_DIR}/folders.conf`;
	#backupDisksConf = `${poolUtils.SHARES_CONFIG_DIR}/time_capsule.conf`;
	#foldersDataset = poolUtils.FOLDERS_DATASET;
	#backupDisksDataset = poolUtils.BACKUP_DISKS_DATASET;
	#shareLabels = { folder: 'Folder', backupDisk: 'Backup disk' };
	constructor() {
		super('share');

		this.declareState({
			shares: { event: 'shares', gated: true, when: (value) => { return Boolean(value); } },
			clients: { event: 'share:clients', audience: 'admin' }
		});

		(async () => {
			await this.#loadShares();
			this.#emitShares();
		})();

		this.eventEmitter
			.on('shares:updated', async () => {
				await this.#loadShares();
				this.#emitShares();
			});
	}

	get configurationFiles() {
		return this.#configurationFiles;
	}

	get foldersConf() {
		return this.#foldersConf;
	}

	get backupDisksConf() {
		return this.#backupDisksConf;
	}

	get foldersDataset() {
		return this.#foldersDataset;
	}

	get shareLabels() {
		return this.#shareLabels;
	}

	get backupDisksDataset() {
		return this.#backupDisksDataset;
	}

	async findFolderShareConfigFile(name) {
		const dir = path.dirname(this.foldersConf);
		const backupDisksConfName = path.basename(this.backupDisksConf);
		let entries;
		try {
			entries = await fs.readdir(dir, { withFileTypes: true });
		} catch {
			return null;
		}
		for (const entry of entries) {
			if (!entry.isFile() || !entry.name.endsWith('.conf')) {
				continue;
			}
			if (entry.name === backupDisksConfName) {
				continue;
			}
			const filepath = path.join(dir, entry.name);
			try {
				const shares = ini.parse(await fs.readFile(filepath, 'utf8'));
				if (shares[name]) {
					return filepath;
				}
			} catch {
				// skip unreadable files
			}
		}
		return null;
	}

	isFolderDataset(dataset) {
		const prefix = `${this.foldersDataset}/`.toLowerCase();
		const name = String(dataset ?? '').toLowerCase();
		const child = name.slice(prefix.length);
		return (name.startsWith(prefix) && child !== '' && !child.includes('/'));
	}

	isBackupDiskDataset(dataset) {
		const prefix = `${this.backupDisksDataset}/`.toLowerCase();
		const name = String(dataset ?? '').toLowerCase();
		const child = name.slice(prefix.length);
		return (name.startsWith(prefix) && child !== '' && !child.includes('/'));
	}

	async pathToZfsDataset(sharePath) {
		if (sharePath === null) {
			return null;
		}
		
		const { stdout: zfsList } = await execa('zfs', ['list', '-o', 'name,mountpoint', '-j']);
		const datasets = JSON.parse(zfsList || '{}')?.datasets || {};
		for (const dataset of Object.values(datasets)) {
			if (sharePath === dataset?.properties?.mountpoint?.value) {
				return dataset.name;
			}
		}
		return null;
	}

	refquotaToZfsString(bytes) {
		if (bytes >= 1024 ** 4) return `${Math.floor(bytes / 1024 ** 4)}T`;
		if (bytes >= 1024 ** 3) return `${Math.floor(bytes / 1024 ** 3)}G`;
		if (bytes >= 1024 ** 2) return `${Math.floor(bytes / 1024 ** 2)}M`;
		if (bytes >= 1024) return `${Math.floor(bytes / 1024)}K`;
		return `${bytes}`;
	}

	generateProjectspace(sharePath) {
		const id = crypto.createHash('sha1').update(sharePath).digest().readUInt32BE(0);
		return (id === 0 ? 1 : id);
	}

	async getPathProjectspace(sharePath) {
		try {
			const { stdout: projectOutput } = await execa('zfs', ['project', '-d', sharePath]);
			const match = projectOutput.match(/^\s*(\d+)\s/);
			if (match) {
				const id = parseInt(match[1], 10);
				return (id > 0 ? id : null);
			}
		} catch (error) {
			// path may not exist or filesystem doesn't support project ids
		}
		return null;
	}

	async #getProjectspaceUsage(datasetName) {
		try {
			const { stdout: projectspaceOutput } = await execa('zfs', ['projectspace', '-Hp', '-o', 'name,used', datasetName]);
			const usage = new Map();
			for (const line of projectspaceOutput.split('\n').filter(Boolean)) {
				const [id, used] = line.split('\t');
				usage.set(parseInt(id, 10), parseInt(used, 10));
			}
			return usage;
		} catch (error) {
			log.error(`Error reading projectspace for ${datasetName}:`, error);
			return new Map();
		}
	}

	async #getZfsDatasets() {
		const { stdout: zfsList } = await execa('zfs', ['list', '-o', `name,mountpoint,used,available,referenced,refquota,usedbydataset,usedbysnapshots,logicalused,${poolUtils.REPLICA_PROPERTY}`, '-j', '--json-int']);
		const datasets = JSON.parse(zfsList || '{}')?.datasets || {};
		return Object.values(datasets).map((dataset) => {
			const props = dataset.properties || {};
			return {
				name: dataset.name,
				mountpoint: props.mountpoint?.value,
				used: props.used?.value ?? null,
				available: props.available?.value ?? null,
				referenced: props.referenced?.value ?? null,
				refquota: props.refquota?.value || null,
				usedbydataset: props.usedbydataset?.value ?? null,
				usedbysnapshots: props.usedbysnapshots?.value ?? null,
				logicalused: props.logicalused?.value ?? null,
				replicaOf: ([undefined, '-'].includes(props[poolUtils.REPLICA_PROPERTY]?.value) ? null : props[poolUtils.REPLICA_PROPERTY].value)
			};
		});
	}

	async #loadShares() {
		try {
			const response = await execa('testparm', ['-s', '-l']);
			const shares = ini.parse(response.stdout);
			delete shares.global;

			const datasets = await this.#getZfsDatasets();
			const datasetByMountpoint = new Map(datasets.map((dataset) => { return [dataset.mountpoint, dataset]; }));

			const findParentDataset = (sharePath) => {
				return datasets
					.filter((dataset) => { return dataset.mountpoint && sharePath.startsWith(dataset.mountpoint.replace(/\/?$/, '/')); })
					.sort((a, b) => { return b.mountpoint.length - a.mountpoint.length; })[0];
			};

			const customPaths = Object.values(shares)
				.map((value) => { return value['path']; })
				.filter((sharePath) => { return sharePath && !datasetByMountpoint.has(sharePath); });
			const projectspaceByPath = new Map();
			await Promise.all(customPaths.map(async (sharePath) => {
				const projectspace = await this.getPathProjectspace(sharePath);
				if (projectspace !== null) {
					projectspaceByPath.set(sharePath, projectspace);
				}
			}));
			const projectspaceDatasets = new Set();
			for (const sharePath of projectspaceByPath.keys()) {
				const parent = findParentDataset(sharePath);
				if (parent) projectspaceDatasets.add(parent.name);
			}
			const projectspaceUsageByDataset = new Map();
			await Promise.all([...projectspaceDatasets].map(async (datasetName) => {
				projectspaceUsageByDataset.set(datasetName, await this.#getProjectspaceUsage(datasetName));
			}));

			const snapshotDatasets = Object.values(shares)
				.map((value) => { return datasetByMountpoint.get(value['path'])?.name; })
				.filter((dataset) => { return this.isFolderDataset(dataset) || this.isBackupDiskDataset(dataset); });
			const snapshotPolicies = await sanoidUtils.getPolicies(snapshotDatasets);

			let promises = Object.entries(shares).map(async ([name, value]) => {
				let share = {
					name: name,
					comment: value['comment'],
					path: value['path'],
					dataset: null,
					hasDataset: false,
					replicaOf: null,
					snapshotPolicy: null,
					validUsers: value['valid users']?.split(/[\s,]+/).filter(Boolean),
					size: 0,
					free: 0,
					alloc: 0,
					cap: 0,
					storage: {
						dataset: 0,
						snapshots: 0,
						compressratio: 0,
						savedbycompression: 0
					},
					isPrivate: (value['guest ok']?.toLowerCase() !== 'yes'),
					isBackupDisk: (value['fruit:time machine'] === 'yes'),
					isEnabled: (value['available']?.toLowerCase() !== 'no')
				};
				try {
					const dataset = datasetByMountpoint.get(value['path']);
					if (dataset) {
						share.dataset = dataset.name;
						share.hasDataset = true;
						share.replicaOf = dataset.replicaOf;
						share.snapshotPolicy = snapshotPolicies[dataset.name] ?? null;
						share.alloc = dataset.referenced ?? 0;
						share.size = dataset.refquota ?? ((dataset.used ?? 0) + (dataset.available ?? 0));
						share.free = Math.max(share.size - share.alloc, 0);
						share.storage = {
							dataset: dataset.usedbydataset ?? 0,
							snapshots: dataset.usedbysnapshots ?? 0,
							compressratio: (dataset.used > 0 ? (dataset.logicalused ?? 0) / dataset.used : 0),
							savedbycompression: Math.max((dataset.logicalused ?? 0) - (dataset.used ?? 0), 0)
						};
					} else if (value['path']) {
						const parent = findParentDataset(value['path']);
						share.hasDataset = Boolean(parent && !poolUtils.PARENT_DATASETS.includes(parent.name));
						share.replicaOf = (share.hasDataset ? parent.replicaOf : null);
						const projectspace = projectspaceByPath.get(value['path']) ?? null;
						const projectspaceUsed = (projectspace !== null && parent ? projectspaceUsageByDataset.get(parent.name)?.get(projectspace) : undefined);
						share.alloc = projectspaceUsed ?? 0;
						if (parent) {
							share.size = parent.refquota ?? ((parent.used ?? 0) + (parent.available ?? 0));
							share.free = parent.available ?? Math.max(share.size - share.alloc, 0);
						}
					}
					share.cap = (share.size > 0 ? share.alloc / share.size * 100 : 0);
				} catch (error) {
					log.error(`Error checking disk space for ${name}:`, error);
				}
				if (share.isBackupDisk && share.path) {
					try {
						const disk = new BackupDisk(share.path);
						share.backups = await disk.getInfo();
					} catch (error) {
						share.backups = null;
					}
				}
				return share;
			});
			this.setState('shares', await Promise.all(promises));
		} catch (error) {
			this.setState('shares', false);
		}
	}

	#emitShares() {
		this.emitState('shares');
	}
}

export default () => {
	return new ShareModule();
};

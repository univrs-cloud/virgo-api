import { execa } from 'execa';
import { APPS_DATASET, REPLICATED_PARENTS, PARENT_DATASETS, SCOPE_PROPERTY, NODE_SCOPE, REPLICA_PROPERTY } from './pool.js';

const readNodeApps = async () => {
	const { exitCode, stdout: zfsGet } = await execa('zfs', ['get', '-j', '-r', '-d', '1', SCOPE_PROPERTY, APPS_DATASET], { reject: false });
	if (exitCode !== 0) {
		return [];
	}

	return Object.values(JSON.parse(zfsGet || '{}')?.datasets || {}).filter((dataset) => {
		return dataset.name !== APPS_DATASET && dataset.properties?.[SCOPE_PROPERTY]?.value?.toLowerCase() === NODE_SCOPE;
	}).map((dataset) => { return dataset.name.slice(APPS_DATASET.length + 1).toLowerCase(); });
};

const isNodeApp = async (name) => {
	return (await readNodeApps()).includes(name.toLowerCase());
};

const listReplicas = async () => {
	const { exitCode, stdout: zfsList } = await execa('zfs', ['list', '-j', '-d', '1', '-o', `name,${REPLICA_PROPERTY}`, ...REPLICATED_PARENTS], { reject: false });
	if (exitCode !== 0) {
		return [];
	}

	return Object.values(JSON.parse(zfsList || '{}')?.datasets || {}).filter((dataset) => {
		const source = dataset.properties?.[REPLICA_PROPERTY]?.value;
		return (Boolean(source) && source !== '-');
	}).map((dataset) => { return dataset.name; });
};

const readMountpoints = async () => {
	const { stdout: zfsList } = await execa('zfs', ['list', '-j', '-o', 'name,mountpoint,mounted']);
	return Object.values(JSON.parse(zfsList || '{}')?.datasets || {}).filter((dataset) => {
		return !PARENT_DATASETS.includes(dataset.name);
	}).map((dataset) => {
		return { name: dataset.name, mountpoint: dataset.properties?.mountpoint?.value, isMounted: dataset.properties?.mounted?.value === 'yes' };
	});
};

const datasetOf = (mountpoints, sharePath) => {
	return mountpoints.filter((dataset) => {
		return dataset.mountpoint && (sharePath === dataset.mountpoint || sharePath?.startsWith(`${dataset.mountpoint}/`));
	}).sort((a, b) => { return b.mountpoint.length - a.mountpoint.length; })[0]?.name ?? null;
};

export {
	readNodeApps,
	isNodeApp,
	listReplicas,
	readMountpoints,
	datasetOf
};

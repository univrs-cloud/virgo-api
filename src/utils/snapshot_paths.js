import path from 'path';
import { lstat, realpath } from 'fs/promises';
import { NEXTCLOUD_DATASET, NEXTCLOUD_DIR, NEXTCLOUD_DATA_ROOT, NEXTCLOUD_USER_FILES, NEXTCLOUD_GROUP_FOLDERS, NEXTCLOUD_SYSTEM_FOLDERS, NEXTCLOUD_APP_DATA_FOLDER_PREFIX } from './nextcloud.js';
import { FOLDER_DATASET_PATTERN } from './pool.js';

const MAX_SELECTION_PATHS = 50000;

const isUserFolder = (name) => {
	return name !== NEXTCLOUD_GROUP_FOLDERS && !name.startsWith(NEXTCLOUD_APP_DATA_FOLDER_PREFIX) && !NEXTCLOUD_SYSTEM_FOLDERS.includes(name);
};

const isUserFilesPath = (relPath) => {
	if (!relPath.startsWith(`${NEXTCLOUD_DATA_ROOT}/`)) {
		return false;
	}

	const [top, sub] = relPath.slice(NEXTCLOUD_DATA_ROOT.length + 1).split('/');
	return isUserFolder(top) && sub === NEXTCLOUD_USER_FILES;
};

const isBrowsable = (target, relPath) => {
	return (target.isNextcloud ? isUserFilesPath(relPath) : (relPath === '' || relPath.startsWith('/')));
};

const isCleanPath = (value) => {
	return typeof value === 'string' && value.startsWith('/') && !value.includes('\0') && !value.includes('\n') && !value.endsWith('/') && path.posix.normalize(value) === value;
};

const isCleanFolder = (value) => {
	return (value === '' || isCleanPath(value));
};

const isInside = (child, folder) => {
	return child.startsWith(`${folder}/`);
};

const resolveTarget = (dataset) => {
	if (dataset === undefined || dataset === null || dataset === '') {
		return { dataset: NEXTCLOUD_DATASET, mountpoint: NEXTCLOUD_DIR, isNextcloud: true };
	}

	const name = String(dataset);
	if (!FOLDER_DATASET_PATTERN.test(name) || ['.', '..'].includes(name.split('/')[2])) {
		throw new Error('Invalid folder.');
	}

	return { dataset: name, mountpoint: `/${name}`, isNextcloud: false };
};

const resolveSnapshotRoot = async (target, snapshot) => {
	if (typeof snapshot !== 'string' || !snapshot || snapshot.includes('/') || snapshot.includes('\0') || ['.', '..'].includes(snapshot)) {
		throw new Error('Invalid snapshot.');
	}

	const expected = `${target.mountpoint}/.zfs/snapshot/${snapshot}`;
	let root;
	try {
		root = await realpath(expected);
	} catch (error) {
		throw new Error('The snapshot no longer exists.');
	}

	if (root !== expected) {
		throw new Error('Invalid snapshot.');
	}

	return root;
};

const resolveSelection = async (target, root, selection, isSelectable) => {
	const paths = (Array.isArray(selection?.items) ? selection.items : []);
	const excluded = (Array.isArray(selection?.excluded) ? selection.excluded : []);
	if (!paths.length || paths.length + excluded.length > MAX_SELECTION_PATHS || !paths.every(isCleanPath) || !excluded.every(isCleanPath)) {
		throw new Error('Invalid selection.');
	}

	const items = [];
	for (const relPath of [...new Set(paths)].sort()) {
		if (items.some((item) => { return item.isDir && isInside(relPath, item.path); })) {
			continue;
		}

		let stats;
		try {
			if (await realpath(`${root}${relPath}`) !== `${root}${relPath}`) {
				throw new Error('Invalid selection.');
			}
			stats = await lstat(`${root}${relPath}`);
		} catch (error) {
			throw new Error(`${path.posix.basename(relPath)} is no longer in that snapshot.`);
		}

		if ((!stats.isFile() && !stats.isDirectory()) || !isSelectable(relPath, stats.isDirectory())) {
			throw new Error('Invalid selection.');
		}
		items.push({ path: relPath, isDir: stats.isDirectory() });
	}

	let common = path.posix.dirname(items[0].path);
	while (common !== '/' && !items.every((item) => { return isInside(item.path, common); })) {
		common = path.posix.dirname(common);
	}
	if (common === '/' && target.isNextcloud) {
		throw new Error('Invalid selection.');
	}

	return { items, excluded: new Set(excluded), common: (common === '/' ? '' : common) };
};

export {
	isUserFolder,
	isUserFilesPath,
	isBrowsable,
	isCleanFolder,
	resolveTarget,
	resolveSnapshotRoot,
	resolveSelection
};

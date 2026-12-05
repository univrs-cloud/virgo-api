import fs from 'fs';
import path from 'path';
import { NEXTCLOUD_DATA_DIR, NEXTCLOUD_USER_FILES, NEXTCLOUD_GROUP_FOLDERS, NEXTCLOUD_SYSTEM_FOLDERS, NEXTCLOUD_APP_DATA_FOLDER_PREFIX } from '../../utils/nextcloud.js';

const getNextcloudPaths = () => {
	const isInternal = (name) => {
		return name.startsWith(NEXTCLOUD_APP_DATA_FOLDER_PREFIX) || name.startsWith('.') || NEXTCLOUD_SYSTEM_FOLDERS.includes(name);
	};

	let entries;
	try {
		entries = fs.readdirSync(NEXTCLOUD_DATA_DIR, { withFileTypes: true });
	} catch {
		return [];
	}

	const paths = [];

	for (const entry of entries) {
		if (!entry.isDirectory()) {
			continue;
		}

		if (isInternal(entry.name)) {
			continue;
		}

		if (entry.name === NEXTCLOUD_GROUP_FOLDERS) {
			let groupEntries;
			try {
				groupEntries = fs.readdirSync(path.join(NEXTCLOUD_DATA_DIR, NEXTCLOUD_GROUP_FOLDERS), { withFileTypes: true });
			} catch {
				continue;
			}
			for (const groupEntry of groupEntries) {
				if (!groupEntry.isDirectory() || !/^\d+$/.test(groupEntry.name)) {
					continue;
				}

				const groupPath = path.join(NEXTCLOUD_DATA_DIR, NEXTCLOUD_GROUP_FOLDERS, groupEntry.name, NEXTCLOUD_USER_FILES);
				if (fs.existsSync(groupPath)) {
					paths.push(groupPath);
				}
			}
		} else {
			const userPath = path.join(NEXTCLOUD_DATA_DIR, entry.name, NEXTCLOUD_USER_FILES);
			if (fs.existsSync(userPath)) {
				paths.push(userPath);
			}
		}
	}

	return paths;
};

const getDownloadsPath = () => {
	const DOWNLOADS = '/downloads';
	return (fs.existsSync(DOWNLOADS) ? [DOWNLOADS] : []);
};

const getCustomPaths = () => {
	return [
		...getNextcloudPaths(),
		...getDownloadsPath()
	];
};

export default {
	name: 'custom_paths',
	commands: {
		'share:paths:custom': {
			handler: (config, socket) => { socket.emit('share:paths:custom', getCustomPaths()); }
		}
	}
};

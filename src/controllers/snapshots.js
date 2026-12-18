import path from 'path';
import { spawn } from 'child_process';
import { once } from 'events';
import { readdir, realpath, stat } from 'fs/promises';
import express from 'express';
import * as autheliaUtils from '../utils/authelia.js';
import * as nextcloudUtils from '../utils/nextcloud.js';
import * as snapshotPathsUtils from '../utils/snapshot_paths.js';
import * as poolUtils from '../utils/pool.js';

const SNAPSHOT_PATH_PATTERN = new RegExp(`^${nextcloudUtils.NEXTCLOUD_DIR}/\\.zfs/snapshot/[^/]+(/.+)$`);
const FOLDER_SNAPSHOT_PATH_PATTERN = new RegExp(`^${poolUtils.FOLDERS_DIR}/[^/]+/\\.zfs/snapshot/[^/]+(/.+)$`);
const SELECTION_LIMIT = '8mb';
const USER_FOLDERS = [nextcloudUtils.NEXTCLOUD_USER_FILES, nextcloudUtils.NEXTCLOUD_USER_TRASH];

const router = express.Router();

const isUserContent = (relPath, isDir) => {
	if (relPath === nextcloudUtils.NEXTCLOUD_DATA_ROOT) {
		return isDir;
	}
	if (!relPath.startsWith(`${nextcloudUtils.NEXTCLOUD_DATA_ROOT}/`)) {
		return false;
	}

	const [top, sub, ...rest] = relPath.slice(nextcloudUtils.NEXTCLOUD_DATA_ROOT.length + 1).split('/');
	if (top.startsWith(nextcloudUtils.NEXTCLOUD_APP_DATA_FOLDER_PREFIX) || nextcloudUtils.NEXTCLOUD_SYSTEM_FOLDERS.includes(top)) {
		return false;
	}
	if (sub === undefined) {
		return isDir;
	}
	if (top === nextcloudUtils.NEXTCLOUD_GROUP_FOLDERS) {
		return true;
	}
	if (!USER_FOLDERS.includes(sub)) {
		return false;
	}
	return (rest.length > 0 || isDir);
};

const sendFolder = (target, res) => {
	const name = path.basename(target);
	const zip = spawn('zip', ['-r', '-q', '-y', '-0', '-nw', '-', '--', name], { cwd: path.dirname(target), stdio: ['ignore', 'pipe', 'ignore'] });
	let isFailed = false;
	const fail = () => {
		isFailed = true;
		zip.kill();
		if (res.headersSent) {
			res.destroy();
			return;
		}

		res.removeHeader('Content-Disposition');
		res.sendStatus(500);
	};

	zip.on('error', fail);
	zip.on('close', (code) => {
		if (isFailed) {
			return;
		}

		if (code !== 0) {
			fail();
			return;
		}

		res.end();
	});
	res.on('close', () => {
		zip.kill();
	});

	res.attachment(`${name}.zip`);
	zip.stdout.pipe(res, { end: false });
};

const authorizeAdmin = async (req, res) => {
	let authorization;
	try {
		authorization = await autheliaUtils.authorize({
			fqdn: req.hostname,
			uri: req.originalUrl,
			clientAddress: req.ip,
			cookie: req.headers.cookie
		});
	} catch (error) {
		res.sendStatus(503);
		return false;
	}

	if (!authorization.isAllowed || !authorization.identity) {
		res.sendStatus(401);
		return false;
	}

	if (!authorization.identity.isAdmin) {
		res.sendStatus(403);
		return false;
	}

	return true;
};

const selectionName = (target, selection) => {
	if (selection.items.length === 1) {
		return path.posix.basename(selection.items[0].path);
	}
	if (!target.isNextcloud) {
		return path.posix.basename(selection.common || target.dataset);
	}

	const [, , user, , ...rest] = selection.common.split('/');
	return (rest.length ? rest[rest.length - 1] : (user || 'nextcloud'));
};

const listSelection = async (zip, root, selection) => {
	const write = async (relPath) => {
		if (!zip.stdin.writable) {
			throw new Error('Archive closed.');
		}
		if (!zip.stdin.write(`${relPath.slice(selection.common.length + 1)}\n`)) {
			await once(zip.stdin, 'drain');
		}
	};
	const walk = async (relPath) => {
		await write(relPath);
		const entries = await readdir(`${root}${relPath}`, { withFileTypes: true });
		for (const entry of entries) {
			const child = `${relPath}/${entry.name}`;
			if (selection.excluded.has(child) || entry.name.includes('\n')) {
				continue;
			}
			if (entry.isDirectory()) {
				await walk(child);
			} else if (entry.isFile()) {
				await write(child);
			}
		}
	};

	for (const item of selection.items) {
		if (item.isDir) {
			await walk(item.path);
		} else {
			await write(item.path);
		}
	}
	zip.stdin.end();
};

const sendSelection = (target, root, selection, res) => {
	const zip = spawn('zip', ['-q', '-y', '-0', '-nw', '-', '-@'], { cwd: `${root}${selection.common}`, stdio: ['pipe', 'pipe', 'ignore'] });
	let isFailed = false;
	const fail = () => {
		if (isFailed) {
			return;
		}

		isFailed = true;
		zip.kill();
		if (res.headersSent) {
			res.destroy();
			return;
		}

		res.removeHeader('Content-Disposition');
		res.sendStatus(500);
	};

	zip.on('error', fail);
	zip.stdin.on('error', () => {});
	zip.on('close', (code) => {
		if (isFailed) {
			return;
		}

		if (code !== 0) {
			fail();
			return;
		}

		res.end();
	});
	res.on('close', () => {
		zip.kill();
	});

	res.attachment(`${selectionName(target, selection)}.zip`);
	zip.stdout.pipe(res, { end: false });
	listSelection(zip, root, selection).catch(fail);
};

router.get('/snapshots/download', async (req, res, next) => {
	if (!await authorizeAdmin(req, res)) {
		return;
	}

	const requested = req.query.path;
	const pattern = [SNAPSHOT_PATH_PATTERN, FOLDER_SNAPSHOT_PATH_PATTERN].find((candidate) => { return typeof requested === 'string' && candidate.test(path.resolve(requested)); });
	if (typeof requested !== 'string' || !path.isAbsolute(requested) || !pattern) {
		res.sendStatus(400);
		return;
	}

	let target;
	let stats;
	try {
		target = await realpath(path.resolve(requested));
		stats = await stat(target);
	} catch (error) {
		res.sendStatus(404);
		return;
	}

	const relPath = pattern.exec(target)?.[1];
	if (!relPath || (!stats.isFile() && !stats.isDirectory()) || (pattern === SNAPSHOT_PATH_PATTERN && !isUserContent(relPath, stats.isDirectory()))) {
		res.sendStatus(404);
		return;
	}

	res.setHeader('Cache-Control', 'no-transform');
	if (stats.isDirectory()) {
		sendFolder(target, res);
		return;
	}

	res.download(target, path.basename(target), { dotfiles: 'allow' }, (error) => {
		if (error && !res.headersSent) {
			next(error);
		}
	});
});

router.post('/snapshots/download', express.urlencoded({ extended: false, limit: SELECTION_LIMIT }), async (req, res, next) => {
	if (!await authorizeAdmin(req, res)) {
		return;
	}

	let requested;
	try {
		requested = JSON.parse(req.body?.selection);
	} catch (error) {
		res.sendStatus(400);
		return;
	}

	let snapshotTarget;
	try {
		snapshotTarget = snapshotPathsUtils.resolveTarget(requested?.dataset);
	} catch (error) {
		res.sendStatus(400);
		return;
	}

	let root;
	try {
		root = await snapshotPathsUtils.resolveSnapshotRoot(snapshotTarget, requested?.snapshot);
	} catch (error) {
		res.sendStatus(404);
		return;
	}

	let selection;
	try {
		selection = await snapshotPathsUtils.resolveSelection(snapshotTarget, root, requested, (relPath, isDir) => { return !snapshotTarget.isNextcloud || isUserContent(relPath, isDir); });
	} catch (error) {
		res.sendStatus(400);
		return;
	}

	res.setHeader('Cache-Control', 'no-transform');
	if (selection.items.length === 1 && !selection.items[0].isDir) {
		const target = `${root}${selection.items[0].path}`;
		res.download(target, path.basename(target), { dotfiles: 'allow' }, (error) => {
			if (error && !res.headersSent) {
				next(error);
			}
		});
		return;
	}

	sendSelection(snapshotTarget, root, selection, res);
});

export default router;

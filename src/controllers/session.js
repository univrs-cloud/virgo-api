import express from 'express';
import { rateLimit } from 'express-rate-limit';
import { generateSync } from 'otplib';
import * as autheliaUtils from '../utils/authelia.js';
import * as sessionsUtils from '../utils/sessions.js';
import * as twoFactorUtils from '../utils/two_factor.js';
import { createLog } from '../utils/log.js';

const log = createLog('session');

const TOTP_PERIOD_SECONDS = 30;
const codeLimiter = rateLimit({
	windowMs: 10 * 60 * 1000,
	limit: 3,
	skipSuccessfulRequests: true,
	standardHeaders: false,
	legacyHeaders: false
});

/**
 * Signing in and out. The session itself is Authelia's: these routes carry credentials to it and its
 * cookies back, and hold nothing in between. Who is signed in is not asked here — the answer travels
 * in the account cookie, written from the session on every request.
 */

const router = express.Router();

/** The name the browser used. Authelia issues a cookie for the domain it is configured with, so a
 * request that arrives by any other name — an address, say — cannot be given a session at all. */
const requestFqdn = (req) => {
	return req.hostname;
};

router.post('/session', async (req, res, next) => {
	const { username, password, keepMeLoggedIn } = req.body || {};
	if (!username || !password) {
		res.sendStatus(400);
		return;
	}

	try {
		const { isAuthenticated, cookies, sessionId } = await autheliaUtils.login({
			username,
			password,
			keepMeLoggedIn: Boolean(keepMeLoggedIn),
			fqdn: requestFqdn(req),
			clientAddress: req.ip
		});
		if (!isAuthenticated) {
			// Whichever half was wrong, the answer is the same one, and the status is all of it.
			res.sendStatus(401);
			return;
		}

		res.setHeader('set-cookie', cookies);
		const { isAllowed } = await autheliaUtils.authorize({
			fqdn: requestFqdn(req),
			clientAddress: req.ip,
			cookie: cookies.map((cookie) => { return cookie.split(';')[0]; }).join('; ')
		});
		if (!isAllowed) {
			res.json({ isCodeRequired: true });
			return;
		}

		await sessionsUtils.create({ sessionId, username, ipAddress: req.ip, userAgent: req.headers['user-agent'] });
		res.json({ isCodeRequired: false });
	} catch (error) {
		next(error);
	}
});

const verifyRecoveryCode = async ({ username, recoveryCode, fqdn, clientAddress, cookie }) => {
	const index = await twoFactorUtils.findRecoveryCode(username, recoveryCode);
	const secret = (index < 0 ? null : await twoFactorUtils.readSecret(username));
	if (!secret) {
		return { isVerified: false, cookies: [] };
	}

	const now = Math.floor(Date.now() / 1000);
	for (const epoch of [now, now + TOTP_PERIOD_SECONDS]) {
		const result = await autheliaUtils.verifyCode({ token: generateSync({ secret, epoch }), fqdn, clientAddress, cookie });
		if (result.isVerified) {
			await twoFactorUtils.useRecoveryCode(username, index);
			return result;
		}
	}

	return { isVerified: false, cookies: [] };
};

router.post('/session/code', codeLimiter, async (req, res, next) => {
	const { code, recoveryCode } = req.body || {};
	if (!code && !recoveryCode) {
		res.sendStatus(400);
		return;
	}

	try {
		const request = { fqdn: requestFqdn(req), clientAddress: req.ip, cookie: req.headers.cookie };
		const username = await autheliaUtils.getUsername(request);
		if (!username) {
			res.sendStatus(401);
			return;
		}

		const { isVerified, cookies, sessionId } = await (recoveryCode ? verifyRecoveryCode({ ...request, username, recoveryCode }) : autheliaUtils.verifyCode({ ...request, token: String(code) }));
		if (!isVerified) {
			res.sendStatus(401);
			return;
		}

		await sessionsUtils.create({ sessionId: (sessionId || autheliaUtils.getSessionId({ cookie: req.headers.cookie })), username, ipAddress: req.ip, userAgent: req.headers['user-agent'] });
		res.setHeader('set-cookie', cookies);
		res.sendStatus(200);
	} catch (error) {
		next(error);
	}
});

router.delete('/session', async (req, res, next) => {
	try {
		const { isEnded, status, cookies } = await autheliaUtils.logout({ cookie: req.headers.cookie, fqdn: requestFqdn(req) });
		if (!isEnded) {
			log.error(`Could not end the session: Authelia answered ${status}.`);
			res.sendStatus(502);
			return;
		}

		await sessionsUtils.remove({ sessionId: autheliaUtils.getSessionId({ cookie: req.headers.cookie }) });
		// The account cookie is written from a page's own authorization, and the next page will find no
		// session to describe; this answer only has to carry Authelia's cookies away.
		res.setHeader('set-cookie', cookies);
		res.status(204).end();
	} catch (error) {
		next(error);
	}
});

export default router;

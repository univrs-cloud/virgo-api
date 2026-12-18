import fs from 'fs/promises';
import path from 'path';
import { X509Certificate } from 'crypto';
import { Resolver } from 'dns/promises';
import * as yaml from 'js-yaml';
import config from '../../config.js';
import docker from './docker_client.js';
import * as traefikConfigUtils from './traefik_config.js';
import * as poolUtils from './pool.js';
import { createLog } from './log.js';

const log = createLog('certificate');

const ACME_STORE = { le: `${poolUtils.TRAEFIK_DIR}/letsencrypt/acme.json`, ledns: `${poolUtils.TRAEFIK_DIR}/letsencrypt/acme-dns.json` };
const PUBLIC_RESOLVERS = ['1.1.1.1', '8.8.8.8'];
const RESOLVE_TIMEOUT_MS = 5000;
const TRAEFIK_LABELS = ['com.docker.compose.project=traefik', 'com.docker.compose.service=traefik'];
const TRAEFIK_LOG_LINES = 500;
const ACME_FAILURE = 'unable to obtain acme certificate for domain';
const RENEWAL_FAILURE = 'error renewing acme certificate: {';
const LOG_HEADER_BYTES = 8;
const ROUTER_RULE_LABEL = /^traefik\.http\.routers\.([^.]+)\.rule$/;

const readCertificateDomains = async (resolver) => {
	const path = ACME_STORE[resolver];
	if (!path) {
		return [];
	}

	try {
		const store = JSON.parse(await fs.readFile(path, 'utf8'));
		return Object.values(store)
			.flatMap((entry) => { return entry?.Certificates || []; })
			.flatMap((certificate) => { return [certificate?.domain?.main, ...(certificate?.domain?.sans || [])]; })
			.filter(Boolean);
	} catch (error) {
		return [];
	}
};

const resolves = async (fqdn) => {
	const resolver = new Resolver({ timeout: RESOLVE_TIMEOUT_MS, tries: 1 });
	resolver.setServers(PUBLIC_RESOLVERS);
	try {
		const addresses = await resolver.resolve4(fqdn);
		return addresses.length > 0;
	} catch (error) {
		return false;
	}
};

const isFleetZone = (fqdn) => {
	return String(fqdn || '').toLowerCase().endsWith(`.${config.fleet.zone}`);
};

const getStatus = async (fqdn, resolver) => {
	if (!fqdn || !resolver) {
		return 'unconfigured';
	}

	const domains = await readCertificateDomains(resolver);
	if (domains.includes(fqdn) || domains.includes(`*.${fqdn}`)) {
		return 'issued';
	}

	return (await resolves(fqdn) ? 'pending' : 'unresolved');
};

const demuxLogs = (output) => {
	if (!Buffer.isBuffer(output)) {
		return String(output || '');
	}

	const chunks = [];
	let offset = 0;
	while (offset + LOG_HEADER_BYTES <= output.length) {
		const size = output.readUInt32BE(offset + 4);
		chunks.push(output.subarray(offset + LOG_HEADER_BYTES, offset + LOG_HEADER_BYTES + size));
		offset += LOG_HEADER_BYTES + size;
	}
	return Buffer.concat(chunks).toString('utf8');
};

const readTraefikLogs = async () => {
	const [container] = await docker.listContainers({ filters: { label: TRAEFIK_LABELS } });
	if (!container) {
		return [];
	}

	const output = await docker.getContainer(container.Id).logs({ stdout: true, stderr: true, timestamps: true, tail: TRAEFIK_LOG_LINES });
	return demuxLogs(output).split('\n');
};

const parseAcmeError = (line) => {
	const match = line.match(/ error=("(?:[^"\\]|\\.)*")/);
	if (!match) {
		return null;
	}

	try {
		const lastLine = JSON.parse(match[1]).split('\n').map((part) => { return part.trim(); }).filter(Boolean).pop() || '';
		const message = lastLine.split(' :: ').pop().replace(/^\[[^\]]*\]\s*/, '').replace(/[:\s]+$/, '');
		return message || null;
	} catch (error) {
		return null;
	}
};

const findAcmeError = (lines, fqdn) => {
	const names = [`"${fqdn.toLowerCase()}"`, `"*.${fqdn.toLowerCase()}"`];
	const line = lines.findLast((line) => {
		const lowerLine = line.toLowerCase();
		return lowerLine.includes(ACME_FAILURE) && names.some((name) => { return lowerLine.includes(name); });
	});
	return (line ? parseAcmeError(line) : null);
};

const findRenewalError = (lines, certificate) => {
	const marker = `${RENEWAL_FAILURE}${certificate.domains[0]} [`;
	const line = lines.findLast((line) => {
		return Date.parse(line.slice(0, line.indexOf(' '))) > certificate.issuedAt && line.toLowerCase().includes(marker);
	});
	return (line ? parseAcmeError(line) : null);
};

const readAcmeError = async (fqdn) => {
	try {
		return findAcmeError(await readTraefikLogs(), fqdn);
	} catch (error) {
		log.error('readAcmeError:', error);
		return null;
	}
};

const getReason = (fqdn, status, acmeError) => {
	if (status.toLowerCase() === 'issued') {
		return null;
	}

	if (status.toLowerCase() === 'unconfigured') {
		return 'Traefik has no domain or certificate resolver configured. Check the node\'s logs.';
	}

	if (status.toLowerCase() === 'unresolved') {
		return `${fqdn} does not resolve yet. DNS may still be propagating, or the record was not created.`;
	}

	const cause = (acmeError
		? `Let's Encrypt could not issue a certificate for ${fqdn}: ${acmeError.replace(/[^.!?]$/, '$&.')}`
		: `Let's Encrypt has not issued a certificate for ${fqdn} yet.`);
	if (isFleetZone(fqdn)) {
		return `${cause} The check runs through fleet: make sure this node can reach fleet and that the router does not intercept DNS on port 53.`;
	}

	return `${cause} Let's Encrypt has to reach this node on TCP 80: make sure port 80 is forwarded to this node, that the A record points to your public IP, and that the connection is not behind CGNAT.`;
};

const read = async () => {
	const fqdn = traefikConfigUtils.getDomain();
	const resolver = traefikConfigUtils.getCertresolver();
	const status = await getStatus(fqdn, resolver);
	const acmeError = (status.toLowerCase() === 'pending' ? await readAcmeError(fqdn) : null);
	return {
		fqdn,
		status,
		reason: getReason(fqdn, status, acmeError),
		canSkip: !isFleetZone(fqdn)
	};
};

const readDomains = (certificate) => {
	return [...new Set([certificate.domain?.main, ...(certificate.domain?.sans || [])].filter(Boolean).map((domain) => { return domain.toLowerCase(); }))];
};

const toKey = (resolver, domains) => {
	return `${resolver}:${domains.join(',')}`;
};

const describeCertificate = (certificate, resolver) => {
	try {
		const x509 = new X509Certificate(Buffer.from(certificate.certificate, 'base64'));
		const issuer = Object.fromEntries(x509.issuer.split('\n').map((part) => { return part.split('='); }));
		return {
			domains: readDomains(certificate),
			issuer: [issuer.O, issuer.CN].filter(Boolean).join(' '),
			issuedAt: x509.validFromDate.getTime(),
			expiresAt: x509.validToDate.getTime(),
			resolver
		};
	} catch (error) {
		return null;
	}
};

const readCertificates = async () => {
	const certificates = await Promise.all(Object.entries(ACME_STORE).map(async ([resolver, path]) => {
		try {
			const store = JSON.parse(await fs.readFile(path, 'utf8'));
			return Object.values(store)
				.flatMap((entry) => { return entry?.Certificates || []; })
				.map((certificate) => { return describeCertificate(certificate, resolver); });
		} catch (error) {
			return [];
		}
	}));
	return certificates.flat().filter(Boolean);
};

const parseHosts = (rule) => {
	return [...String(rule || '').matchAll(/Host(?:SNI)?\(([^)]*)\)/g)]
		.flatMap((match) => { return [...match[1].matchAll(/`([^`]+)`/g)].map((host) => { return host[1].toLowerCase(); }); })
		.filter((host) => { return !host.includes('{{'); });
};

const readFileRouterHosts = async () => {
	const files = await fs.readdir(poolUtils.TRAEFIK_CONFIG_DIR).catch(() => { return []; });
	const hosts = [];
	for (const file of files.filter((file) => { return file.endsWith('.yml'); })) {
		try {
			const doc = yaml.load(await fs.readFile(path.join(poolUtils.TRAEFIK_CONFIG_DIR, file), 'utf8'));
			const routers = [...Object.values(doc?.http?.routers || {}), ...Object.values(doc?.tcp?.routers || {})];
			for (const router of routers) {
				const isRequested = Boolean(router?.tls?.certResolver);
				hosts.push(...parseHosts(router?.rule).map((host) => { return { host, user: { type: 'file', name: file.replace(/\.yml$/, '') }, isRequested }; }));
			}
		} catch (error) {
			continue;
		}
	}
	return hosts;
};

const readRouterHosts = async () => {
	const fqdn = traefikConfigUtils.getDomain()?.toLowerCase();
	const clusterDomain = traefikConfigUtils.getClusterDomain()?.toLowerCase();
	const resolver = traefikConfigUtils.getCertresolver();
	const hosts = [fqdn, clusterDomain].filter(Boolean).map((host) => { return { host, user: { type: 'node' }, isRequested: Boolean(resolver) }; });

	for (const shortcut of await traefikConfigUtils.readAll()) {
		if (shortcut.isEnabled && shortcut.subdomain && clusterDomain) {
			hosts.push({ host: `${shortcut.subdomain.toLowerCase()}.${clusterDomain}`, user: { type: 'shortcut', name: shortcut.name }, isRequested: resolver.toLowerCase() === 'le' });
		}
	}

	for (const container of await docker.listContainers({ all: true })) {
		const labels = Object.fromEntries(Object.entries(container.Labels || {}).map(([key, value]) => { return [key.toLowerCase(), value]; }));
		const name = labels['com.docker.compose.project'] || container.Names?.[0]?.replace(/^\//, '');
		const isRouted = container.State === 'running' || labels['traefik.docker.allownonrunning']?.toLowerCase() === 'true';
		for (const [key, rule] of Object.entries(labels)) {
			const router = key.match(ROUTER_RULE_LABEL)?.[1];
			if (!router || !name) {
				continue;
			}

			const isRequested = isRouted && Boolean(labels[`traefik.http.routers.${router}.tls.certresolver`]);
			hosts.push(...parseHosts(rule).map((host) => { return { host, user: { type: 'app', name }, isRequested }; }));
		}
	}
	hosts.push(...await readFileRouterHosts());
	return hosts;
};

const covers = (domain, host) => {
	return domain === host || (domain.startsWith('*.') && host.split('.').slice(1).join('.') === domain.slice(2));
};

const uniqueUsers = (users) => {
	return [...new Map(users.map((user) => { return [`${user.type}:${user.name ?? ''}`, user]; })).values()];
};

const list = async () => {
	try {
		const [certificates, routerHosts] = await Promise.all([readCertificates(), readRouterHosts()]);
		const isCovered = (host) => {
			return certificates.some((certificate) => { return certificate.domains.some((domain) => { return covers(domain, host); }); });
		};
		const waitingHosts = [...new Set(routerHosts.filter((routerHost) => { return routerHost.isRequested && !isCovered(routerHost.host); }).map((routerHost) => { return routerHost.host; }))];
		const lines = await readTraefikLogs().catch((error) => { log.error('Traefik logs:', error); return []; });
		return {
			certificates: certificates.map((certificate) => {
				return {
					...certificate,
					error: findRenewalError(lines, certificate),
					usedBy: uniqueUsers(routerHosts
						.filter((routerHost) => { return certificate.domains.some((domain) => { return covers(domain, routerHost.host); }); })
						.map((routerHost) => { return routerHost.user; }))
				};
			}),
			waiting: waitingHosts.map((host) => {
				return {
					domain: host,
					error: findAcmeError(lines, host),
					usedBy: uniqueUsers(routerHosts.filter((routerHost) => { return routerHost.host === host; }).map((routerHost) => { return routerHost.user; }))
				};
			})
		};
	} catch (error) {
		log.error('Certificates:', error);
		return { certificates: [], waiting: [] };
	}
};

const remove = async (certificates) => {
	const keys = new Set(certificates.map((certificate) => { return toKey(certificate.resolver, certificate.domains); }));
	let removed = 0;
	for (const [resolver, path] of Object.entries(ACME_STORE)) {
		const content = await fs.readFile(path, 'utf8').catch((error) => {
			if (error.code === 'ENOENT') {
				return null;
			}

			throw error;
		});
		if (!content) {
			continue;
		}

		const store = JSON.parse(content);
		let storeRemoved = 0;
		for (const entry of Object.values(store)) {
			if (!Array.isArray(entry?.Certificates)) {
				continue;
			}

			const kept = entry.Certificates.filter((certificate) => { return !keys.has(toKey(resolver, readDomains(certificate))); });
			storeRemoved += entry.Certificates.length - kept.length;
			entry.Certificates = kept;
		}
		if (storeRemoved > 0) {
			await fs.writeFile(path, JSON.stringify(store, null, 2));
			removed += storeRemoved;
		}
	}
	return removed;
};

export {
	read,
	list,
	remove,
	isFleetZone
};

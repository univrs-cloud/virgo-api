import fs from 'fs';
import path from 'path';
import * as yaml from 'js-yaml';
import * as poolUtils from './pool.js';
import * as appsUtils from './apps.js';
import { createLog } from './log.js';

const log = createLog('traefik_config');

const TRAEFIK_ENV_PATH = `${poolUtils.TRAEFIK_DIR}/${appsUtils.COMPOSE_DIR}/.env`;
const IGNORED_FILES = ['traefik.yml', 'local-service.yml'];
const DISABLED_EXTENSION = '.disabled';

/**
 * Reads the DOMAIN value from the Traefik .env file
 * @returns {string|null}
 */
const getDomain = () => {
	try {
		if (!fs.existsSync(TRAEFIK_ENV_PATH)) {
			log.error(`Traefik .env file not found: ${TRAEFIK_ENV_PATH}`);
			return null;
		}

		const content = fs.readFileSync(TRAEFIK_ENV_PATH, 'utf8');
		const match = content.match(/^DOMAIN=["']?([^"'\n]+)["']?$/m);
		if (!match) {
			log.error('DOMAIN not found in Traefik .env file');
			return null;
		}
		
		return match[1].trim();
	} catch (error) {
		log.error('Error reading Traefik .env file:', error.message);
		return null;
	}
};

const getClusterDomain = () => {
	const domain = getDomain();
	return (domain ? domain.split('.').slice(1).join('.') : null);
};

/**
 * Reads the CERTRESOLVER value from the Traefik .env file
 * @returns {string}
 */
const getCertresolver = () => {
	try {
		if (!fs.existsSync(TRAEFIK_ENV_PATH)) {
			return '';
		}

		const content = fs.readFileSync(TRAEFIK_ENV_PATH, 'utf8');
		const match = content.match(/^CERTRESOLVER=["']?([^"'\n]*)["']?$/m);
		return (match ? match[1].trim() : '');
	} catch (error) {
		return '';
	}
};

/**
 * Reads all Traefik YAML config files from the config directory
 * @returns {Promise<Array<{name: string, config: object}>>}
 */
const readAll = async () => {
	const configs = [];
	
	try {
		if (!fs.existsSync(poolUtils.TRAEFIK_CONFIG_DIR)) {
			return configs;
		}
		
		const files = fs.readdirSync(poolUtils.TRAEFIK_CONFIG_DIR);
		
		for (const file of files) {
			const isEnabled = file.endsWith('.yml');
			if ((!isEnabled && !file.endsWith(`.yml${DISABLED_EXTENSION}`)) || IGNORED_FILES.includes(file)) {
				continue;
			}
			
			const filePath = path.join(poolUtils.TRAEFIK_CONFIG_DIR, file);
			const content = fs.readFileSync(filePath, 'utf8');
			
			try {
				const parsed = parse(content);
				if (parsed) {
					configs.push({
						name: file.replace(/\.yml(\.disabled)?$/, ''),
						configFile: file,
						isEnabled,
						...parsed
					});
				}
			} catch (error) {
				log.error(`Error parsing Traefik config ${file}:`, error.message);
			}
		}
	} catch (error) {
		log.error('Error reading Traefik configs:', error.message);
	}
	
	return configs;
};

/**
 * Pre-processes YAML content to remove Go template syntax before parsing
 * @param {string} content - Raw YAML content with Go templates
 * @returns {string} - YAML content safe for parsing
 */
const preprocessYaml = (content) => {
	// Remove Go template if/else/end blocks for tls field
	// Replace the entire tls template block with a simple placeholder
	return content
		.replace(/tls:\s*\{\{\s*if[^}]*\}\}[\s\S]*?\{\{\s*end\s*\}\}/g, 'tls: {}')
		.replace(/\{\{\s*env\s*`[^`]*`\s*\}\}/g, 'TEMPLATE_VAR');
};

/**
 * Parses a Traefik YAML config and extracts relevant fields
 * @param {string} yamlContent - Raw YAML content
 * @returns {object|null} - Parsed config with subdomain, backendUrl, isAuthRequired
 */
const parse = (yamlContent) => {
	const preprocessed = preprocessYaml(yamlContent);
	const doc = yaml.load(preprocessed);
	
	if (!doc?.http?.routers || !doc?.http?.services) {
		return null;
	}
	
	const routerNames = Object.keys(doc.http.routers);
	if (routerNames.length === 0) {
		return null;
	}
	
	const routerName = routerNames[0];
	const router = doc.http.routers[routerName];
	const service = doc.http.services[routerName];
	
	if (!router?.rule || !service?.loadBalancer?.servers?.[0]?.url) {
		return null;
	}
	
	// Extract subdomain from router rule: Host(`subdomain.TEMPLATE_VAR`)
	const ruleMatch = router.rule.match(/Host\(`([^`]+?)\.(?:\{\{|TEMPLATE_VAR)/);
	const subdomain = ruleMatch ? ruleMatch[1] : null;
	
	// Extract backend URL from service
	const backendUrl = service.loadBalancer.servers[0].url;
	
	// Check if authelia middleware is present
	const middlewares = router.middlewares || [];
	const isAuthRequired = middlewares.includes('authelia@file');
	
	return {
		subdomain,
		backendUrl,
		isAuthRequired
	};
};

/**
 * Matches a Traefik config to a shortcut by comparing protocol, subdomain, and domain
 * @param {object} config - Parsed Traefik config
 * @param {object} shortcut - Shortcut object with url field
 * @returns {boolean}
 */
const match = (config, shortcut) => {
	const domain = getClusterDomain();
	if (!config?.subdomain || !shortcut?.url || !domain) {
		return false;
	}
	
	try {
		const url = new URL(shortcut.url);
		
		// Check protocol is https
		if (url.protocol !== 'https:') {
			return false;
		}
		
		// Check hostname matches subdomain.domain
		const expectedHostname = `${config.subdomain}.${domain}`;
		const matches = url.hostname === expectedHostname;
		return matches;
	} catch {
		return false;
	}
};

/**
 * Generates a Traefik YAML config from options
 * @param {string} name - Router/service name
 * @param {object} options - Config options
 * @param {string} options.subdomain - Subdomain for router rule
 * @param {string} options.backendUrl - Backend service URL
 * @param {boolean} options.isAuthRequired - Include authelia middleware
 * @returns {string} - YAML config string
 */
const generate = (name, options) => {
	const { subdomain, backendUrl, isAuthRequired } = options;
	
	const middlewares = isAuthRequired
		? `
        - "secure-headers@file"
        - "authelia@file"`
		: `
        - "secure-headers@file"`;
	
	// Use template string to preserve Go template syntax exactly
	return `http:
  routers:
    ${name}:
      rule: "Host(\`${subdomain}.{{ join \`.\` (rest (splitList \`.\` (env \`DOMAIN\`))) }}\`)"
      entryPoints:
        - "https"
      service: "${name}"
      tls: {{ if or (eq (env \`CERTRESOLVER\`) "") (eq (env \`CERTRESOLVER\`) "ledns") }}
        {}
      {{ else }}
        certResolver: "{{ env \`CERTRESOLVER\` }}"
      {{ end }}
      middlewares:${middlewares}

  services:
    ${name}:
      loadBalancer:
        servers:
          - url: "${backendUrl}"
        serversTransport: "insecure-transport@file"
`;
};

/**
 * Writes a Traefik config file
 * @param {string} name - Config name (becomes {name}.yml)
 * @param {object} options - Config options
 * @returns {Promise<boolean>}
 */
const write = async (name, options) => {
	try {
		const yamlContent = generate(name, options);
		const enabledPath = path.join(poolUtils.TRAEFIK_CONFIG_DIR, `${name}.yml`);
		const disabledPath = `${enabledPath}${DISABLED_EXTENSION}`;
		const isEnabled = (options.isEnabled !== false);
		
		// Ensure directory exists
		if (!fs.existsSync(poolUtils.TRAEFIK_CONFIG_DIR)) {
			fs.mkdirSync(poolUtils.TRAEFIK_CONFIG_DIR, { recursive: true });
		}
		
		fs.writeFileSync((isEnabled ? enabledPath : disabledPath), yamlContent, 'utf8');
		fs.rmSync((isEnabled ? disabledPath : enabledPath), { force: true });
		return true;
	} catch (error) {
		log.error(`Error writing Traefik config ${name}:`, error.message);
		return false;
	}
};

/**
 * Deletes a Traefik config file
 * @param {string} name - Config name (deletes {name}.yml)
 * @returns {Promise<boolean>}
 */
const remove = async (name) => {
	try {
		const filePaths = [path.join(poolUtils.TRAEFIK_CONFIG_DIR, `${name}.yml`), path.join(poolUtils.TRAEFIK_CONFIG_DIR, `${name}.yml${DISABLED_EXTENSION}`)];
		const existingPaths = filePaths.filter((filePath) => { return fs.existsSync(filePath); });
		existingPaths.forEach((filePath) => { fs.unlinkSync(filePath); });
		return (existingPaths.length > 0);
	} catch (error) {
		log.error(`Error deleting Traefik config ${name}:`, error.message);
		return false;
	}
};

const setEnabled = async (name, isEnabled) => {
	try {
		const enabledPath = path.join(poolUtils.TRAEFIK_CONFIG_DIR, `${name}.yml`);
		const disabledPath = `${enabledPath}${DISABLED_EXTENSION}`;
		const [fromPath, toPath] = (isEnabled ? [disabledPath, enabledPath] : [enabledPath, disabledPath]);
		if (fs.existsSync(fromPath)) {
			fs.renameSync(fromPath, toPath);
		}
		return fs.existsSync(toPath);
	} catch (error) {
		log.error(`Could not ${(isEnabled ? 'enable' : 'disable')} Traefik config ${name}:`, error);
		return false;
	}
};

/**
 * Enriches shortcuts with Traefik config data
 * @param {Array} shortcuts - Array of shortcut objects
 * @returns {Promise<Array>} - Shortcuts with traefik field added
 */
const enrichShortcuts = async (shortcuts) => {
	const configs = await readAll();
	
	return shortcuts.map((shortcut) => {
		const matchedConfig = configs.find((config) => match(config, shortcut));
		
		return {
			...shortcut,
			traefik: matchedConfig ? {
				subdomain: matchedConfig.subdomain,
				backendUrl: matchedConfig.backendUrl,
				isAuthRequired: matchedConfig.isAuthRequired,
				isEnabled: matchedConfig.isEnabled,
				configFile: matchedConfig.configFile
			} : null
		};
	});
};

export {
	getDomain,
	getClusterDomain,
	getCertresolver,
	readAll,
	match,
	write,
	remove,
	setEnabled,
	enrichShortcuts
};

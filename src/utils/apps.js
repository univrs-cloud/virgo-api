const COMPOSE_DIR = '.docker';
const ENV_LINE_PATTERN = /^([A-Za-z_][A-Za-z0-9_]*)="(.*)"$/gm;
const CUSTOM_NAME_PREFIX = 'custom-';
const MANIFEST_ACCEPT = [
	'application/vnd.docker.distribution.manifest.list.v2+json',
	'application/vnd.oci.image.index.v1+json',
	'application/vnd.docker.distribution.manifest.v2+json',
	'application/vnd.oci.image.manifest.v1+json'
].join(',');

export {
	COMPOSE_DIR,
	ENV_LINE_PATTERN,
	CUSTOM_NAME_PREFIX,
	MANIFEST_ACCEPT
};

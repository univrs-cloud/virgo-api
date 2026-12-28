import fs from 'fs/promises';
import { execa } from 'execa';
import validator from 'validator';
import DataService from '../../database/data_service.js';

const msmtpConfigurationFile = '/etc/msmtprc';
const zedConfigurationFile = '/etc/zfs/zed.d/zed.rc';
const aptListchangesConfigurationFile = '/etc/apt/listchanges.conf';

const generateMsmtpConfig = (config) => {
	return `defaults
${(config.username && config.password ? 'auth on' : 'auth off')}
tls on
tls_starttls ${(config.encryption === 'ssl' ? 'off' : 'on' )}
tls_certcheck off

account alerts
host ${config.address}
port ${config.port}
${(config.username && config.password ? `user ${config.username}\npassword ${config.password}` : '')}
from ${config.sender}

account default : alerts
`;
};

const generateZedConfig = (config) => {
	return `ZED_EMAIL_ADDR="${config.recipients.join(' ')}"
ZED_EMAIL_PROG="/usr/local/bin/virgo-zfs-email"
ZED_EMAIL_OPTS="-s '@SUBJECT@' @ADDRESS@ "
ZED_NOTIFY_INTERVAL_SECS=3600
ZED_NOTIFY_VERBOSE=1
ZED_NOTIFY_DATA=1
ZED_SYSLOG_SUBCLASS_EXCLUDE="history_event"
`;
};

const generateAptListchangesConfig = (config) => {
	return `[apt]
frontend=log
which=both
email_address=${config.recipients.join(',')}
email_format=html
confirm=false
headers=false
reverse=false
save_seen=/var/lib/apt/listchanges
no_network=true
`;
};

const assertConfiguration = (config) => {
	const address = String(config?.address ?? '');
	if (!validator.isFQDN(address, { require_tld: false }) && !validator.isIP(address, 4)) {
		throw new Error(`'${address}' is not a valid server address.`);
	}

	if (!validator.isPort(String(config?.port ?? ''))) {
		throw new Error(`'${config?.port}' is not a valid port.`);
	}

	if (!validator.isEmail(String(config?.sender ?? ''))) {
		throw new Error(`'${config?.sender}' is not a valid sender address.`);
	}

	const invalid = config.recipients.find((recipient) => { return !validator.isEmail(String(recipient ?? '')); });
	if (invalid !== undefined) {
		throw new Error(`'${invalid}' is not a valid recipient address.`);
	}
};

const updateSmtpConfiguration = async (job, module) => {
	let config = job.data.config;
	await module.updateJobProgress(job, `Saving notification server...`);
	
	if (!config?.recipients) {
		config.recipients = [];
	}
	if (config.recipients.length === 0) {
		config.recipients.push('voyager@univrs.cloud');
	}

	assertConfiguration(config);
	await DataService.setConfiguration('smtp', config);
	module.eventEmitter.emit('configuration:updated');
	return `Notification server saved.`;
};

const updateNotificationConfigurationFiles = async () => {
	const configuration = await DataService.getConfiguration();
	if (!configuration?.smtp) {
		return;
	}

	const smtp = configuration.smtp;

	// Ensure recipients is a non-empty array so downstream generators don't throw.
	if (!Array.isArray(smtp.recipients) || smtp.recipients.length === 0) {
		smtp.recipients = ['voyager@univrs.cloud'];
	}

	await fs.writeFile(msmtpConfigurationFile, generateMsmtpConfig(smtp), 'utf8');
	await fs.writeFile(zedConfigurationFile, generateZedConfig(smtp), 'utf8');
	await fs.writeFile(aptListchangesConfigurationFile, generateAptListchangesConfig(smtp), 'utf8');
	await execa('systemctl', ['restart', 'zfs-zed'], { reject: false });
};

const register = (module) => {
	module.eventEmitter
		.on('configuration:updated', updateNotificationConfigurationFiles);
};

export default {
	name: 'smtp',
	register,
	updateNotificationConfigurationFiles,
	commands: {
		'configuration:smtp:update': { job: 'smtp:update' }
	},
	jobs: {
		'smtp:update': updateSmtpConfiguration
	}
};

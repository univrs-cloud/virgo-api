import { randomUUID } from 'crypto';
import fs from 'fs/promises';
import path from 'path';

const TEMPLATES_DIR = path.join(import.meta.dirname, 'templates');
const LOGO_FILE = path.join(import.meta.dirname, '..', '..', '..', '..', 'virgo-ui/app/dist/assets/icons/icon_96x96.png');
const LOGO_ID = 'logo@univrs';
const HTML_ENTITIES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', '\'': '&#39;' };

const escapeHtml = (value) => {
	return String(value).replace(/[&<>"']/g, (character) => { return HTML_ENTITIES[character]; });
};

const renderTemplate = async (name, values) => {
	const template = await fs.readFile(path.join(TEMPLATES_DIR, `${name}.html`), 'utf8');
	return template.trim().replace(/\{\{(\w+)\}\}/g, (match, key) => { return values[key]; });
};

const encode = (content) => {
	return Buffer.from(content).toString('base64').replace(/.{76}/g, '$&\n');
};

const encodeHeader = (value) => {
	const text = String(value).replace(/\s+/g, ' ').trim();
	return (/^[\x20-\x7e]*$/.test(text) ? text : `=?utf-8?B?${Buffer.from(text).toString('base64')}?=`);
};

const composeMessage = async ({ to, subject, text, content }) => {
	const html = await renderTemplate('layout', { logo: `cid:${LOGO_ID}`, content });
	const logo = await fs.readFile(LOGO_FILE);
	const alternative = `alternative-${randomUUID()}`;
	const related = `related-${randomUUID()}`;
	return [
		`To: ${to.join(', ')}`,
		`Subject: ${encodeHeader(subject)}`,
		'Auto-Submitted: auto-generated',
		'MIME-Version: 1.0',
		`Content-Type: multipart/alternative; boundary="${alternative}"`,
		'',
		`--${alternative}`,
		'Content-Type: text/plain; charset=utf-8',
		'Content-Transfer-Encoding: base64',
		'',
		encode(text),
		`--${alternative}`,
		`Content-Type: multipart/related; boundary="${related}"; type="text/html"`,
		'',
		`--${related}`,
		'Content-Type: text/html; charset=utf-8',
		'Content-Transfer-Encoding: base64',
		'',
		encode(html),
		`--${related}`,
		'Content-Type: image/png; name="logo.png"',
		'Content-Transfer-Encoding: base64',
		`Content-ID: <${LOGO_ID}>`,
		'Content-Disposition: inline; filename="logo.png"',
		'',
		encode(logo),
		`--${related}--`,
		`--${alternative}--`,
		''
	].join('\n');
};

export {
	escapeHtml,
	renderTemplate,
	composeMessage
};

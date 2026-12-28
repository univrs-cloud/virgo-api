import { text as readText } from 'stream/consumers';
import * as emailHelpers from './helpers.js';

const [subject, ...to] = process.argv.slice(2);
const text = await readText(process.stdin);
const content = await emailHelpers.renderTemplate('zfs', { text: emailHelpers.escapeHtml(text.trimEnd()) });
process.stdout.write(await emailHelpers.composeMessage({ to, subject, text, content }));

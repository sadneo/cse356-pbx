// Closes ended billing periods on the host-run web app.
// Usage: pnpm billing:tick
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const WEB_ENV_FILE = join(ROOT, '..', 'frontend', '.env.local');

function parseEnv(text) {
  const values = {};
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/.exec(line);
    if (match) values[match[1]] = match[2];
  }
  return values;
}

function env() {
  const fromFile = existsSync(WEB_ENV_FILE) ? parseEnv(readFileSync(WEB_ENV_FILE, 'utf8')) : {};
  return { ...fromFile, ...process.env };
}

const values = env();
const user = values.FREESWITCH_XML_CURL_USER ?? 'freeswitch';
const secret = values.FREESWITCH_XML_CURL_SECRET;
const base = values.BILLING_TICK_URL ?? 'http://127.0.0.1:3000';
if (!secret) {
  console.error('FREESWITCH_XML_CURL_SECRET is missing (frontend/.env.local).');
  process.exit(1);
}

const response = await fetch(new URL('/api/internal/billing/tick', base), {
  method: 'POST',
  headers: {
    Authorization: `Basic ${Buffer.from(`${user}:${secret}`).toString('base64')}`,
  },
});
const body = await response.text();
if (!response.ok) {
  console.error(`Billing tick failed (${response.status}): ${body}`);
  process.exit(1);
}
console.log(body);

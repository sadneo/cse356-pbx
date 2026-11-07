// Concurrent HTTP probe used to find dashboard/API bottlenecks before splitting processes.
// Usage: pnpm load:probe [--rows 20000] [--concurrency 40] [--seconds 8] [--keep]
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const postgres = createRequire(join(ROOT, '../frontend/packages/db/package.json'))('postgres');

const WEB_ENV_FILE = join(ROOT, '..', 'frontend', '.env.local');

function parseEnv(text) {
  const values = {};
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/.exec(line);
    if (match) values[match[1]] = match[2].replace(/^['"]|['"]$/g, '');
  }
  return values;
}

function env() {
  const fromFile = existsSync(WEB_ENV_FILE) ? parseEnv(readFileSync(WEB_ENV_FILE, 'utf8')) : {};
  return { ...fromFile, ...process.env };
}

function arg(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  if (index === -1) return fallback;
  return process.argv[index + 1] ?? fallback;
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[index] ?? 0;
}

async function timeMany(label, concurrency, seconds, run) {
  const deadline = Date.now() + seconds * 1000;
  const samples = [];
  let errors = 0;
  async function worker() {
    while (Date.now() < deadline) {
      const started = performance.now();
      try {
        await run();
        samples.push(performance.now() - started);
      } catch {
        errors += 1;
        samples.push(performance.now() - started);
      }
    }
  }
  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  samples.sort((a, b) => a - b);
  const totalSec = seconds;
  return {
    label,
    n: samples.length,
    errors,
    rps: samples.length / totalSec,
    p50: percentile(samples, 50),
    p95: percentile(samples, 95),
    p99: percentile(samples, 99),
  };
}

function printRow(row) {
  const ms = (value) => `${value.toFixed(1)}ms`;
  console.log(
    `${row.label.padEnd(28)} n=${String(row.n).padStart(5)}  err=${String(row.errors).padStart(4)}  ` +
      `rps=${row.rps.toFixed(1).padStart(6)}  p50=${ms(row.p50).padStart(9)}  p95=${ms(row.p95).padStart(9)}  p99=${ms(row.p99).padStart(9)}`,
  );
}

const values = env();
const databaseUrl = values.DATABASE_URL;
const base = values.WEB_BASE_URL?.includes('docker')
  ? 'http://127.0.0.1:3000'
  : (values.BILLING_TICK_URL ?? 'http://127.0.0.1:3000');
const email = values.LOAD_PROBE_EMAIL ?? 'owner@demo.pbx.local';
const password = values.LOAD_PROBE_PASSWORD ?? 'demo-password';
const rows = Number(arg('rows', '20000'));
const concurrency = Number(arg('concurrency', '40'));
const seconds = Number(arg('seconds', '8'));
const keep = process.argv.includes('--keep');
const curlUser = values.FREESWITCH_XML_CURL_USER ?? 'freeswitch';
const curlSecret = values.FREESWITCH_XML_CURL_SECRET;

if (!databaseUrl) {
  console.error('DATABASE_URL is missing (frontend/.env.local).');
  process.exit(1);
}

const sql = postgres(databaseUrl, { max: 4 });
const marker = 'loadprobe-';

try {
  const [tenant] = await sql`
    SELECT id, sip_domain FROM tenants WHERE sip_domain LIKE 'demo-pizza%' LIMIT 1
  `;
  if (!tenant) {
    console.error('Seed tenant demo-pizza was not found. Run pnpm db:seed.');
    process.exit(1);
  }

  console.log(`Inserting ${rows} synthetic CDRs on ${tenant.sip_domain}…`);
  await sql`
    INSERT INTO call_logs (
      tenant_id, call_uuid, direction, caller_number, callee_number,
      started_at, ended_at, duration_sec, outcome
    )
    SELECT
      ${tenant.id}::uuid,
      ${marker} || g::text,
      'incoming',
      '+1555' || lpad((g % 10000)::text, 7, '0'),
      '+15551230001',
      now() - (g || ' seconds')::interval,
      now() - (g || ' seconds')::interval + interval '30 seconds',
      30,
      'answered'
    FROM generate_series(1, ${rows}::int) AS g
    ON CONFLICT (call_uuid) DO NOTHING
  `;

  const login = await fetch(new URL('/api/v1/tokens', base), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  const loginBody = await login.json().catch(() => ({}));
  if (!login.ok || !loginBody.apiKey) {
    console.error(`Login failed (${login.status}): ${JSON.stringify(loginBody)}`);
    process.exit(1);
  }
  const auth = { Authorization: `Bearer ${loginBody.apiKey}` };

  async function get(path) {
    const response = await fetch(new URL(path, base), { headers: auth });
    if (!response.ok) throw new Error(`${path} ${response.status}`);
    await response.arrayBuffer();
  }

  const jobs = [
    ['GET /calls browse', () => get('/api/v1/calls?pageSize=25')],
    ['GET /calls search ILIKE', () => get('/api/v1/calls?number=5551&pageSize=25')],
    ['GET /calls pageSize=10', () => get('/api/v1/calls?pageSize=10')],
    ['GET /invoices', () => get('/api/v1/invoices?pageSize=25')],
    ['GET /voicemail', () => get('/api/v1/voicemail?pageSize=25')],
    ['GET /tickets', () => get('/api/v1/tickets?pageSize=25')],
    ['GET /extensions', () => get('/api/v1/extensions')],
  ];

  if (curlSecret) {
    jobs.push([
      'POST xml_curl dialplan',
      async () => {
        const body = new URLSearchParams({
          section: 'dialplan',
          'Hunt-Context': 'public',
          'Hunt-Destination-Number': '+15551230001',
        });
        const response = await fetch(new URL('/api/internal/freeswitch/dialplan', base), {
          method: 'POST',
          headers: {
            Authorization: `Basic ${Buffer.from(`${curlUser}:${curlSecret}`).toString('base64')}`,
            'content-type': 'application/x-www-form-urlencoded',
          },
          body,
        });
        if (!response.ok) throw new Error(`dialplan ${response.status}`);
        await response.arrayBuffer();
      },
    ]);
  }

  console.log(
    `Hitting ${base} with ${concurrency} workers for ${seconds}s each. Next.js, Postgres, and xml_curl share this process.`,
  );
  const results = [];
  for (const [label, run] of jobs) {
    const row = await timeMany(label, concurrency, seconds, run);
    printRow(row);
    results.push(row);
  }

  results.sort((a, b) => b.p95 - a.p95);
  console.log('\nSlowest p95 first (candidates to split out of the Next.js process):');
  for (const row of results) printRow(row);
} finally {
  if (!keep) {
    const deleted = await sql`DELETE FROM call_logs WHERE call_uuid LIKE ${marker + '%'}`;
    console.log(`Removed ${deleted.count} synthetic CDRs.`);
  } else {
    console.log('Left synthetic CDRs in place (--keep).');
  }
  await sql.end({ timeout: 5 });
}

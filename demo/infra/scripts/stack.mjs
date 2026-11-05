// Helper for the development stack: `node infra/scripts/stack.mjs <up|down|reset|logs|ps|env>`.
//
// - Creates infra/.env from infra/.env.example, replacing every "change-me" with a random secret.
// - Normalizes line endings (CRLF breaks shell scripts inside Linux containers).
// - Runs docker compose with the right project file.
// - Migrates Postgres after it is healthy so Kamailio can start against the views.
//
// apps/web/.env.local is added once that package exists.
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const INFRA_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');
const ROOT = join(INFRA_DIR, '..');
const ENV_FILE = join(INFRA_DIR, '.env');
const ENV_EXAMPLE = join(INFRA_DIR, '.env.example');
const COMPOSE_FILE = join(INFRA_DIR, 'docker-compose.yml');

/** Generates a URL-safe random secret (hex keeps it safe inside connection strings). */
function randomSecret(bytes = 18) {
  return randomBytes(bytes).toString('hex');
}

function ensureInfraEnv() {
  if (existsSync(ENV_FILE)) return;
  const template = readFileSync(ENV_EXAMPLE, 'utf8');
  const filled = template.replace(/change-me/g, () => randomSecret());
  writeFileSync(ENV_FILE, filled);
  console.log(`Created ${ENV_FILE} with random secrets.`);
}

function normalizeLineEndings() {
  spawnSync(process.execPath, [join(ROOT, 'scripts', 'normalize-eol.mjs')], { stdio: 'ignore' });
}

/** Applies Drizzle migrations and the Kamailio views (idempotent). */
function migrateDatabase() {
  const pnpm = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
  const result = spawnSync(pnpm, ['--filter', '@pbx/db', 'migrate'], {
    cwd: ROOT,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
  return result.status ?? 1;
}

function compose(args) {
  const result = spawnSync(
    'docker',
    ['compose', '--env-file', ENV_FILE, '-f', COMPOSE_FILE, ...args],
    { stdio: 'inherit' },
  );
  return result.status ?? 1;
}

const command = process.argv[2] ?? 'up';
ensureInfraEnv();
normalizeLineEndings();

switch (command) {
  case 'up': {
    // Kamailio reads the `kamailio.*` views at start-up, so the database must be migrated first.
    let status = compose(['up', '-d', '--wait', 'postgres', 's3']);
    if (status === 0) status = migrateDatabase();
    if (status === 0) status = compose(['up', '-d', '--build']);
    process.exit(status);
    break;
  }
  case 'down':
    process.exit(compose(['down']));
    break;
  case 'reset':
    // Removes containers AND volumes (database, object storage, certificates).
    process.exit(compose(['down', '-v']));
    break;
  case 'logs':
    process.exit(compose(['logs', '-f', '--tail=100', ...process.argv.slice(3)]));
    break;
  case 'ps':
    process.exit(compose(['ps']));
    break;
  case 'env':
    process.exit(0);
    break;
  default:
    console.error(`Unknown command "${command}". Use up | down | reset | logs | ps | env.`);
    process.exit(2);
}

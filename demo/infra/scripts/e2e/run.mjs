#!/usr/bin/env node
/**
 * SIP end-to-end tests for the dev stack.
 *
 * This first slice covers digest authentication only:
 *
 *   SIPp (extension 103) -> Kamailio LAN listener -> Postgres (subscriber / location)
 *
 * Later commits add IVR DTMF, hold, voicemail and codec checks on the same runner.
 *
 * Usage
 * -----
 *   pnpm stack:up          # Docker stack (Kamailio, RTPEngine, FreeSWITCH, Postgres, S3)
 *   pnpm db:seed           # demo tenant and extensions
 *   pnpm e2e:sip           # this script; add `--only <name>` to run a single case
 *
 * SIPp message traces and rendered scenarios are written to infra/e2e/.out/ for troubleshooting.
 */
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSippImage, DOCKER_NETWORK, runSippToEnd } from './lib/sipp.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..', '..', '..');

/** Demo data created by `pnpm db:seed` (fixed, development-only credentials). */
const DOMAIN = 'demo-pizza.sip.pbx.local';
const OWNER = { user: '103', password: 'demo-ext-103' };

/** Fixed addresses of the SIPp containers (inside the 172.28.0.0/24 network of the stack). */
const CALLER_IP = '172.28.0.30';
const SIP_PORT = 5061;

class Failure extends Error {}

function expect(condition, message) {
  if (!condition) throw new Failure(message);
}

function tail(text = '') {
  return text.split('\n').slice(-25).join('\n');
}

function runCommand(command, args, options = {}) {
  return spawnSync(command, args, {
    encoding: 'utf8',
    cwd: repoRoot,
    // pnpm is a .cmd shim on Windows and needs a shell; docker is a real executable.
    shell: command === 'pnpm' && process.platform === 'win32',
    ...options,
  });
}

/** Fails early with a helpful message when something the tests depend on is not running. */
function checkPreconditions() {
  const ps = runCommand('docker', ['ps', '--format', '{{.Names}} {{.Status}}']);
  if (ps.status !== 0) throw new Error('Docker is not available. Is Docker Desktop running?');
  for (const service of ['kamailio', 'postgres']) {
    const line = ps.stdout.split('\n').find((row) => row.startsWith(`pbx-demo-${service}-`));
    if (!line) {
      throw new Error(`Container pbx-demo-${service}-1 is not running. Run \`pnpm stack:up\`.`);
    }
    if (/unhealthy|starting/.test(line)) {
      throw new Error(`Container ${line.split(' ')[0]} is not healthy yet: ${line}`);
    }
  }

  const network = runCommand('docker', ['network', 'inspect', DOCKER_NETWORK]);
  if (network.status !== 0) throw new Error(`Docker network ${DOCKER_NETWORK} does not exist.`);
}

/** Registers (or, with expires 0, unregisters) an extension from the caller address. */
function register(user, password, ip, port, expires, name) {
  return runSippToEnd({
    name,
    template: 'register.xml',
    tokens: { USER: user, DOMAIN, EXPIRES: expires },
    ip,
    port,
    user,
    password,
    timeoutSec: 15,
  });
}

const cases = [
  {
    name: 'register',
    title: 'REGISTER with digest authentication works, a wrong password is rejected',
    async run() {
      const ok = await register(
        OWNER.user,
        OWNER.password,
        CALLER_IP,
        SIP_PORT,
        120,
        'register-103',
      );
      expect(ok.code === 0, `valid credentials were rejected:\n${tail(ok.output)}`);

      const bad = await register(
        OWNER.user,
        'wrong-password',
        CALLER_IP,
        SIP_PORT,
        120,
        'register-bad',
      );
      expect(bad.code !== 0, 'a REGISTER with a wrong password was accepted');

      const unregister = await register(
        OWNER.user,
        OWNER.password,
        CALLER_IP,
        SIP_PORT,
        0,
        'unregister-103',
      );
      expect(unregister.code === 0, `unregister failed:\n${tail(unregister.output)}`);
    },
  },
];

async function main() {
  const onlyIndex = process.argv.indexOf('--only');
  const only = onlyIndex >= 0 ? process.argv[onlyIndex + 1] : undefined;

  checkPreconditions();
  buildSippImage();

  let failed = 0;
  let executed = 0;
  for (const testCase of cases) {
    if (only && testCase.name !== only) continue;
    executed += 1;
    const started = Date.now();
    try {
      await testCase.run();
      console.log(`PASS  ${testCase.title}  (${((Date.now() - started) / 1000).toFixed(1)}s)`);
    } catch (error) {
      failed += 1;
      console.log(`FAIL  ${testCase.title}`);
      console.log(`      ${String(error.message).split('\n').join('\n      ')}`);
      if (!(error instanceof Failure)) console.log(error.stack);
    }
  }

  console.log(`\n${executed - failed}/${executed} cases passed. Traces: infra/e2e/.out/`);
  process.exit(failed === 0 && executed > 0 ? 0 : 1);
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});

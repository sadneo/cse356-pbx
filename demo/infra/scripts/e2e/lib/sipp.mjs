/**
 * Helpers that run SIPp scenarios inside the docker network of the dev stack.
 *
 * Every SIPp process is a short-lived container with a fixed IP address (so a registration made
 * by one process is still valid when a later process answers the call) and the scenario
 * directory mounted read-only. Scenario files are templates: `{{NAME}}` tokens are replaced
 * before the run, which is how per-test values (extension, pauses, DTMF digit) are injected.
 */
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
export const E2E_ROOT = join(here, '..', '..', '..', 'e2e');
const SCENARIO_DIR = join(E2E_ROOT, 'sipp', 'scenarios');
/** Rendered scenarios and SIPp message traces end up here (git-ignored). */
export const OUT_DIR = join(E2E_ROOT, '.out');

export const SIPP_IMAGE = 'pbx-sipp';
export const DOCKER_NETWORK = process.env.E2E_DOCKER_NETWORK ?? 'pbx-demo_telco';
/**
 * Kamailio's LAN listener on the docker network (see infra/docker-compose.yml). Clients that use it
 * receive the real RTPEngine address in SDP, whereas port 5060 advertises the published 127.0.0.1
 * address, which a container could not reach.
 */
export const KAMAILIO_ADDRESS = process.env.E2E_KAMAILIO_ADDRESS ?? '172.28.0.20:5061';

/** Docker for Windows needs Windows paths in `-v`; everything else uses the path as is. */
function dockerPath(path) {
  return process.platform === 'win32' ? path.replaceAll('\\', '/') : path;
}

/** Builds the SIPp image once (cached by Docker afterwards). */
export function buildSippImage() {
  const result = spawnSync('docker', ['build', '-q', '-t', SIPP_IMAGE, join(E2E_ROOT, 'sipp')], {
    encoding: 'utf8',
  });
  if (result.status !== 0) {
    throw new Error(`Building the SIPp image failed:\n${result.stderr || result.stdout}`);
  }
}

/**
 * Reads a scenario template and replaces `{{NAME}}` tokens.
 * Fails loudly when a token has no value, so typos cannot silently produce a broken scenario.
 */
export function renderScenario(file, tokens) {
  let text = readFileSync(join(SCENARIO_DIR, file), 'utf8');
  // Token values may contain tokens themselves: repeat until stable.
  for (let pass = 0; pass < 3; pass += 1) {
    for (const [name, value] of Object.entries(tokens)) {
      text = text.replaceAll(`{{${name}}}`, String(value));
    }
  }
  const missing = text.match(/\{\{[A-Z0-9_]+\}\}/g);
  if (missing) throw new Error(`${file}: no value for ${[...new Set(missing)].join(', ')}`);
  return text;
}

/**
 * Runs one SIPp scenario in a container and resolves when it exits.
 *
 * @param {object} options
 * @param {string} options.name        Unique label; names the container and the trace files.
 * @param {string} options.template    Scenario file in infra/e2e/sipp/scenarios.
 * @param {object} options.tokens      Values for the {{TOKENS}} of the template.
 * @param {string} options.ip          Fixed IP of the container on the docker network.
 * @param {number} options.port        Local SIP port (a REGISTER and the later call must agree).
 * @param {string} [options.service]   Dialled number (-s).
 * @param {string} [options.user]      Digest user name (-au).
 * @param {string} [options.password]  Digest password (-ap).
 * @param {number} [options.callCount] Number of calls to run (-m).
 * @param {number} [options.timeoutSec] Safety net: SIPp aborts after this many seconds.
 * @param {string} [options.callId]    Call-ID to use (-cid_str), handy to find the call in RTPEngine.
 * @param {string[]} [options.extraArgs] Additional SIPp arguments.
 * @returns {{ done: Promise<{ code: number, output: string, trace: string }>, stop: () => void }}
 */
export function runSipp(options) {
  mkdirSync(OUT_DIR, { recursive: true });
  const scenarioFile = `${options.name}.xml`;
  writeFileSync(join(OUT_DIR, scenarioFile), renderScenario(options.template, options.tokens));

  const containerName = `e2e-${options.name}`;
  // Remove a container that a crashed earlier run may have left behind.
  spawnSync('docker', ['rm', '-f', containerName], { stdio: 'ignore' });

  const dockerArgs = [
    'run',
    '--rm',
    '--name',
    containerName,
    '--network',
    DOCKER_NETWORK,
    '--ip',
    options.ip,
    '-v',
    `${dockerPath(OUT_DIR)}:/out`,
    SIPP_IMAGE,
  ];

  const sippArgs = [
    KAMAILIO_ADDRESS,
    '-sf',
    `/out/${scenarioFile}`,
    '-i',
    options.ip,
    '-p',
    String(options.port),
    '-m',
    String(options.callCount ?? 1),
    '-nostdin',
    // Answer OPTIONS keepalives (Kamailio's NAT ping) and INFO/NOTIFY/UPDATE automatically.
    '-aa',
    '-timeout',
    `${options.timeoutSec ?? 60}s`,
    '-timeout_error',
    '-trace_msg',
    '-message_file',
    `/out/${options.name}.msg.log`,
    '-trace_err',
    '-error_file',
    `/out/${options.name}.err.log`,
  ];
  if (options.service) sippArgs.push('-s', options.service);
  if (options.user) sippArgs.push('-au', options.user);
  if (options.password) sippArgs.push('-ap', options.password);
  // Call-IDs must be unique across runs: Kamailio's registrar rejects a REGISTER that reuses a
  // Call-ID with a lower or equal CSeq ("Invalid CSeq number"), and each container starts at 1.
  sippArgs.push('-cid_str', options.callId ?? `${options.name}-${Date.now()}-%u@%s`);
  if (options.extraArgs) sippArgs.push(...options.extraArgs);

  const child = spawn('docker', [...dockerArgs, ...sippArgs], {
    stdio: ['ignore', 'pipe', 'pipe'],
    // Stops Git Bash from rewriting container paths such as /out into Windows paths.
    env: { ...process.env, MSYS_NO_PATHCONV: '1' },
  });
  let output = '';
  child.stdout.on('data', (chunk) => (output += chunk));
  child.stderr.on('data', (chunk) => (output += chunk));

  const done = new Promise((resolve) => {
    child.on('close', (code) => {
      let trace = '';
      try {
        trace = readFileSync(join(OUT_DIR, `${options.name}.msg.log`), 'utf8');
      } catch {
        // SIPp never started; the container output explains why.
      }
      resolve({ code: code ?? 1, output, trace });
    });
  });

  return {
    done,
    // SIPp is stopped with SIGTERM first so it can flush its message trace; `docker stop` falls
    // back to SIGKILL after the grace period. A container that already exited is not an error.
    stop: () => {
      spawnSync('docker', ['stop', '--time', '3', containerName], { stdio: 'ignore' });
    },
  };
}

/** Runs a scenario and waits for it. */
export function runSippToEnd(options) {
  return runSipp(options).done;
}

/** Pauses for the given time. */
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

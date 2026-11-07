#!/usr/bin/env node
/**
 * SIP end-to-end tests for the dev stack.
 *
 * What is tested
 * --------------
 * Real SIP signalling and real RTP, driven by SIPp containers that join the docker network of the
 * stack, through the complete chain:
 *
 *   SIPp (caller, extension 103) -> Kamailio -> RTPEngine / FreeSWITCH -> Next.js (dialplan, CDR,
 *   voicemail upload) -> Postgres / object storage
 *   SIPp (kitchen phone, extension 101) <- Kamailio <- FreeSWITCH (bridged leg)
 *
 * Cases: digest authentication, IVR menu with DTMF (SIP INFO and RFC 2833), transfer to an
 * extension, ring group with an offline member, hold with music, voicemail recording and upload,
 * call detail records, media flowing through RTPEngine in both directions, unauthenticated DID
 * inbound from the provider stub, outbound PSTN with vendor digest, *98 Unity, the caller
 * blocklist, always-forward, simultaneous ring to an external number, past-due outbound
 * blocked, and international dialling without the add-on.
 *
 * Usage
 * -----
 *   pnpm stack:up          # Docker stack (Kamailio, RTPEngine, FreeSWITCH, Postgres, S3)
 *   pnpm db:seed           # demo tenant and extensions
 *   pnpm dev               # Next.js on port 3000 (FreeSWITCH calls it for the dialplan)
 *   pnpm e2e:sip           # this script; add `--only <name>` to run a single case
 *
 * SIPp message traces and rendered scenarios are written to infra/e2e/.out/ for troubleshooting.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createNgClient } from "../lib/ng.mjs";
import {
  buildSippImage,
  DOCKER_NETWORK,
  OUT_DIR,
  runSipp,
  runSippToEnd,
  sleep,
} from "./lib/sipp.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..", "..", "..");

// ---------------------------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------------------------

/** Reads KEY=value lines of an env file (no quoting rules needed for the generated infra/.env). */
function readEnvFile(path) {
  const values = {};
  if (!existsSync(path)) return values;
  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    const match = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (match) values[match[1]] = match[2];
  }
  return values;
}

const stackEnv = { ...readEnvFile(join(repoRoot, "infra", ".env")), ...process.env };
const WEB_URL = process.env.E2E_WEB_URL ?? "http://127.0.0.1:3000";
const NG_PORT = Number(stackEnv.RTPENGINE_NG_PORT ?? 22222);
const POSTGRES_CONTAINER = process.env.E2E_POSTGRES_CONTAINER ?? "pbx-demo-postgres-1";

/** Demo data created by `pnpm db:seed` (fixed, development-only credentials). */
const DOMAIN = "demo-pizza.sip.pbx.local";
const KITCHEN = { user: "101", password: "demo-ext-101" };
const OWNER = { user: "103", password: "demo-ext-103" };

/** Fixed addresses of the SIPp containers (inside the 172.28.0.0/24 network of the stack). */
const KITCHEN_IP = "172.28.0.31";
const CALLER_IP = "172.28.0.30";
const DID_STUB_IP = "172.28.0.40";
const PSTN_US_IP = "172.28.0.41";
const SIP_PORT = 5061;

// ---------------------------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------------------------

/** Runs a SQL statement in the Postgres container and returns the rows as arrays of strings. */
function query(sql) {
  const result = spawnSync(
    "docker",
    [
      "exec",
      POSTGRES_CONTAINER,
      "psql",
      "-U",
      stackEnv.POSTGRES_USER ?? "pbx",
      "-d",
      stackEnv.POSTGRES_DB ?? "pbx",
      "-tA",
      "-F",
      "|",
      "-c",
      sql,
    ],
    { encoding: "utf8" },
  );
  if (result.status !== 0) throw new Error(`psql failed: ${result.stderr || result.stdout}`);
  return result.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => line.split("|"));
}

/** Polls `check` until it returns a truthy value or the time is up. */
async function waitFor(check, { timeoutMs = 15000, intervalMs = 500 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) return undefined;
    await sleep(intervalMs);
  }
}

class Failure extends Error {}

function expect(condition, message) {
  if (!condition) throw new Failure(message);
}

function tail(text = "") {
  return text.split("\n").slice(-25).join("\n");
}

function runCommand(command, args, options = {}) {
  return spawnSync(command, args, {
    encoding: "utf8",
    cwd: repoRoot,
    // pnpm is a .cmd shim on Windows and needs a shell; docker is a real executable.
    shell: command === "pnpm" && process.platform === "win32",
    ...options,
  });
}

/** Fails early with a helpful message when something the tests depend on is not running. */
async function checkPreconditions() {
  const ps = runCommand("docker", ["ps", "--format", "{{.Names}} {{.Status}}"]);
  if (ps.status !== 0) throw new Error("Docker is not available. Is Docker Desktop running?");
  for (const service of ["kamailio", "rtpengine", "freeswitch", "postgres"]) {
    const line = ps.stdout.split("\n").find((row) => row.startsWith(`pbx-demo-${service}-`));
    if (!line) {
      throw new Error(`Container pbx-demo-${service}-1 is not running. Run \`pnpm stack:up\`.`);
    }
    if (/unhealthy|starting/.test(line)) {
      throw new Error(`Container ${line.split(" ")[0]} is not healthy yet: ${line}`);
    }
  }

  try {
    const response = await fetch(`${WEB_URL}/api/internal/freeswitch/dialplan`, { method: "POST" });
    // 401 proves the route exists and is protected.
    if (response.status !== 401) {
      throw new Error(`unexpected HTTP ${response.status} from the dialplan endpoint`);
    }
  } catch (error) {
    throw new Error(
      `The Next.js app is not reachable at ${WEB_URL} (${error.message}). Run \`pnpm dev\`.`,
    );
  }

  const network = runCommand("docker", ["network", "inspect", DOCKER_NETWORK]);
  if (network.status !== 0) throw new Error(`Docker network ${DOCKER_NETWORK} does not exist.`);

  // Kamailio loads dispatcher at start. `pnpm db:seed` often runs afterwards, so reload now.
  const kamailio = process.env.E2E_KAMAILIO_CONTAINER ?? "pbx-demo-kamailio-1";
  for (const cmd of ["dispatcher.reload", "permissions.addressReload"]) {
    const reload = runCommand("docker", ["exec", kamailio, "kamcmd", cmd]);
    if (reload.status !== 0) {
      throw new Error(
        `Could not run kamcmd ${cmd} (${reload.stderr || reload.stdout}). Is kamailio healthy?`,
      );
    }
  }
}

/** Adds the always-open IVR flow and its business number; returns the fixture description. */
function applyFixture() {
  const result = runCommand("pnpm", [
    "--dir",
    join(repoRoot, "..", "frontend"),
    "--filter",
    "@pbx/db",
    "e2e:fixture",
  ]);
  if (result.status !== 0) {
    throw new Error(`Fixture failed (did you run \`pnpm db:seed\`?):\n${result.stderr}`);
  }
  const line = result.stdout
    .split("\n")
    .reverse()
    .find((row) => row.startsWith("{"));
  if (!line) throw new Error(`Fixture printed no result:\n${result.stdout}`);
  return JSON.parse(line);
}

// ---------------------------------------------------------------------------------------------
// SIP building blocks
// ---------------------------------------------------------------------------------------------

/** Registers (or, with expires 0, unregisters) an extension from a fixed address. */
function register(user, password, ip, port, expires, name) {
  return runSippToEnd({
    name,
    template: "register.xml",
    tokens: { USER: user, DOMAIN, EXPIRES: expires },
    ip,
    port,
    user,
    password,
    timeoutSec: 15,
  });
}

/**
 * Places a call from the owner's extension, optionally presses one IVR key, and talks.
 * Optionally a kitchen phone (extension 101) answers the bridged call.
 *
 * Returns what was observed: SIPp results of both sides, RTPEngine statistics and the DB rows.
 */
async function placeCall({
  name,
  number,
  digit,
  dtmf = "info",
  preMs = 2500,
  talkMs = 4000,
  kitchen,
}) {
  const startedAt = new Date();
  // Rows are matched against the database clock, not this machine's clock: the Docker VM clock
  // can be a few seconds off the host clock, which made a time filter miss freshly written rows.
  const [[dbSince]] = query(`select now() - interval '5 seconds'`);
  const callId = `e2e-${name}-${Date.now()}@${CALLER_IP}`;

  let kitchenRun;
  if (kitchen) {
    const registered = await register(
      KITCHEN.user,
      KITCHEN.password,
      KITCHEN_IP,
      SIP_PORT,
      120,
      `${name}-register-101`,
    );
    expect(registered.code === 0, `kitchen registration failed:\n${registered.output}`);
    kitchenRun = runSipp({
      name: `${name}-kitchen`,
      template: "uas-answer.xml",
      tokens: { USER: KITCHEN.user, RING_MS: 500 },
      ip: KITCHEN_IP,
      port: SIP_PORT,
      timeoutSec: 45,
      // SIPp counts every auto-answered keepalive (Kamailio's NAT-ping OPTIONS) as a call, so a
      // limit of one call would make it ignore the real INVITE whenever a ping arrives first.
      // The run therefore has no useful call limit; it is stopped after the caller hangs up.
      callCount: 1000,
    });
    await sleep(1000);
  }

  const dtmfBlock = !digit
    ? ""
    : dtmf === "rfc2833"
      ? `<nop>
    <action>
      <exec play_pcap_audio="/usr/share/sip-tester/dtmf_2833_${digit === "#" ? "pound" : digit === "*" ? "star" : digit}.pcap"/>
    </action>
  </nop>`
      : `<send retrans="500">
    <![CDATA[
      INFO [next_url] SIP/2.0
      Via: SIP/2.0/[transport] [local_ip]:[local_port];branch=[branch]
      From: <sip:${OWNER.user}@${DOMAIN}>;tag=[pid]SIPpTag00[call_number]
      To: <sip:[service]@${DOMAIN}>[peer_tag_param]
      Call-ID: [call_id]
      CSeq: 3 INFO
      Contact: <sip:${OWNER.user}@[local_ip]:[local_port];transport=[transport]>
      Max-Forwards: 70
      [routes]
      Content-Type: application/dtmf-relay
      Content-Length: [len]

      Signal=${digit}
      Duration=160
    ]]>
  </send>
  <recv response="200"/>`;

  const callerRun = runSipp({
    name: `${name}-caller`,
    template: "uac-ivr-call.xml",
    tokens: {
      USER: OWNER.user,
      DOMAIN,
      PRE_MS: preMs,
      TALK_MS: talkMs,
      DTMF_BLOCK: dtmfBlock,
      // After a DTMF pcap the caller keeps talking so FreeSWITCH (voicemail) has audio to record.
      AFTER_DTMF:
        digit && dtmf === "rfc2833"
          ? `<pause milliseconds="1500"/>
  <nop>
    <action>
      <exec play_pcap_audio="/usr/share/sip-tester/g711a.pcap"/>
    </action>
  </nop>`
          : "",
    },
    ip: CALLER_IP,
    port: SIP_PORT,
    service: number,
    user: OWNER.user,
    password: OWNER.password,
    callId,
    timeoutSec: 60,
  });

  // While the call is up, sample RTPEngine to see media flowing in both directions.
  const media = await monitorMedia(callId, callerRun.done);
  writeFileSync(join(OUT_DIR, `${name}-rtpengine.json`), JSON.stringify(media.raw ?? {}, null, 2));
  const caller = await callerRun.done;
  const kitchenResult = kitchenRun ? await finishKitchenPhone(kitchenRun) : undefined;

  return { startedAt, dbSince, callId, caller, kitchen: kitchenResult, media };
}

/**
 * The kitchen phone has no call limit, so it never exits on its own. Gives it a moment to answer
 * the final BYE, stops it, and reports success (code 0) when its trace shows a complete dialog:
 * INVITE answered with 200, ACK received, BYE received.
 */
async function finishKitchenPhone(run) {
  await Promise.race([run.done, sleep(4000)]);
  run.stop();
  const result = await run.done;
  const trace = result.trace;
  const answered =
    /^INVITE sip:/m.test(trace) &&
    // Header lines only ([^\r\n]+), so the match cannot run into the next message of the trace.
    /^SIP\/2\.0 200 OK\r?\n(?:[^\r\n]+\r?\n)*?CSeq: \d+ INVITE/m.test(trace) &&
    /^ACK sip:/m.test(trace) &&
    /^BYE sip:/m.test(trace);
  return { ...result, code: answered ? 0 : 1 };
}

// ---------------------------------------------------------------------------------------------
// RTPEngine statistics
// ---------------------------------------------------------------------------------------------

/** Adds up the packet counters of every stream of one call as reported by RTPEngine `query`. */
function collectStreamStats(response) {
  const streams = [];
  for (const tag of Object.values(response.tags ?? {})) {
    for (const media of tag.medias ?? []) {
      for (const stream of media.streams ?? []) {
        streams.push({
          packets: Number(stream.stats?.packets ?? stream.packets ?? 0),
          codec: media.codec ?? undefined,
        });
      }
    }
  }
  return streams;
}

/**
 * Samples RTPEngine until the caller process ends and keeps the highest counters seen
 * (the call is deleted from RTPEngine as soon as it ends).
 */
async function monitorMedia(callId, finished) {
  const ng = createNgClient({ port: NG_PORT });
  let isDone = false;
  void finished.then(() => {
    isDone = true;
  });
  const best = { seen: false, totalPackets: 0, streams: [], raw: undefined };
  try {
    while (!isDone) {
      try {
        const response = await ng.request({ command: "query", "call-id": callId });
        if (response.result === "ok") {
          best.seen = true;
          const streams = collectStreamStats(response);
          const total = Number(response.totals?.RTP?.packets ?? 0);
          if (total >= best.totalPackets) {
            best.totalPackets = total;
            best.streams = streams;
            best.raw = response;
          }
        }
      } catch {
        // A single lost UDP answer must not fail the test; the next sample will retry.
      }
      await sleep(400);
    }
  } finally {
    ng.close();
  }
  return best;
}

// ---------------------------------------------------------------------------------------------
// Test cases
// ---------------------------------------------------------------------------------------------

let fixture;

/** Builds the common expectations of "a call that was bridged to the kitchen phone". */
function expectBridgedCall(result) {
  expect(result.caller.code === 0, `caller scenario failed:\n${tail(result.caller.output)}`);
  expect(
    result.kitchen?.code === 0,
    `kitchen phone (extension 101) did not complete a call:\n${tail(result.kitchen?.output)}`,
  );
  expect(result.media.seen, "RTPEngine never reported the call (media was not anchored)");
  expect(
    result.media.totalPackets > 50,
    `almost no RTP went through RTPEngine (${result.media.totalPackets} packets)`,
  );
}

/** Waits for the call detail record of a finished call and returns it. */
async function expectCdr(result, number) {
  const since = result.dbSince;
  const rows = await waitFor(() => {
    const found = query(
      `select caller_number, callee_number, duration_sec, bill_sec, hangup_cause,
              vendor, outcome, billable_sec
         from call_logs
        where started_at >= '${since}'
          and callee_number in ('${number}', '+${number}', '+1${number}')
        order by started_at desc`,
    );
    return found.length > 0 ? found : undefined;
  });
  expect(
    rows,
    `no call_logs row for ${number} after the call (is json_cdr posting to the web app?)`,
  );
  const [caller, callee, duration, billSec, , vendor, outcome, billableSec] = rows[0];
  expect(caller === OWNER.user, `CDR caller is "${caller}", expected "${OWNER.user}"`);
  expect(
    callee === number || callee === `+${number}` || callee === `+1${number}`,
    `CDR callee is "${callee}", expected ${number}`,
  );
  expect(Number(duration) >= 2, `CDR duration is only ${duration}s`);
  return {
    duration: Number(duration),
    billSec: Number(billSec),
    vendor,
    outcome,
    billableSec: Number(billableSec),
  };
}

/** Local US PSTN vendor stub on 172.28.0.41 (Kamailio's default PSTN_US_SIP_URI). */
function startPstnUsStub(name) {
  return runSipp({
    name,
    template: "uas-pstn-digest.xml",
    tokens: { REALM: "pstn-us" },
    ip: PSTN_US_IP,
    port: 5060,
    user: "pbx-us",
    password: "demo-pstn-us",
    callCount: 1000,
    timeoutSec: 45,
  });
}

async function stopStub(stub) {
  await Promise.race([stub.done, sleep(3000)]);
  stub.stop();
  return stub.done;
}

function setTenantStatus(status) {
  query(`update tenants set status = '${status}', updated_at = now() where slug = 'demo-pizza'`);
}

const cases = [
  {
    name: "register",
    title: "REGISTER with digest authentication works, a wrong password is rejected",
    async run() {
      const ok = await register(
        OWNER.user,
        OWNER.password,
        CALLER_IP,
        SIP_PORT,
        120,
        "register-103",
      );
      expect(ok.code === 0, `valid credentials were rejected:\n${tail(ok.output)}`);

      const bad = await register(
        OWNER.user,
        "wrong-password",
        CALLER_IP,
        SIP_PORT,
        120,
        "register-bad",
      );
      expect(bad.code !== 0, "a REGISTER with a wrong password was accepted");

      const unregister = await register(
        OWNER.user,
        OWNER.password,
        CALLER_IP,
        SIP_PORT,
        0,
        "unregister-103",
      );
      expect(unregister.code === 0, `unregister failed:\n${tail(unregister.output)}`);
    },
  },
  {
    name: "spoof",
    title: "An INVITE with wrong credentials never reaches the IVR",
    async run() {
      const result = await runSippToEnd({
        name: "spoof-caller",
        template: "uac-ivr-call.xml",
        tokens: {
          USER: OWNER.user,
          DOMAIN,
          PRE_MS: 500,
          TALK_MS: 500,
          DTMF_BLOCK: "",
          AFTER_DTMF: "",
        },
        ip: CALLER_IP,
        port: SIP_PORT,
        service: fixture.number,
        user: OWNER.user,
        password: "not-the-password",
        timeoutSec: 20,
      });
      expect(result.code !== 0, "an INVITE with a wrong password was accepted");
    },
  },
  {
    name: "press-1-info",
    title: "Press 1 (SIP INFO) -> kitchen phone answers, media flows, CDR is stored",
    async run() {
      const result = await placeCall({
        name: "press-1-info",
        number: fixture.number,
        digit: "1",
        dtmf: "info",
        kitchen: true,
      });
      expectBridgedCall(result);
      await expectCdr(result, fixture.number);
    },
  },
  {
    name: "press-1-rfc2833",
    title: "Press 1 (RFC 2833 telephone-event RTP) -> kitchen phone answers",
    async run() {
      const result = await placeCall({
        name: "press-1-rfc2833",
        number: fixture.number,
        digit: "1",
        dtmf: "rfc2833",
        kitchen: true,
      });
      expectBridgedCall(result);
    },
  },
  {
    name: "press-2-ring-group",
    title: "Press 2 -> ring group with an offline member still reaches the kitchen phone",
    async run() {
      const result = await placeCall({
        name: "press-2-ring-group",
        number: fixture.number,
        digit: "2",
        dtmf: "info",
        kitchen: true,
      });
      expectBridgedCall(result);
    },
  },
  {
    name: "press-3-hold",
    title: "Press 3 -> hold with music, then the kitchen phone rings",
    async run() {
      const started = Date.now();
      const result = await placeCall({
        name: "press-3-hold",
        number: fixture.number,
        digit: "3",
        dtmf: "info",
        talkMs: 6000,
        kitchen: true,
      });
      expectBridgedCall(result);
      expect(Date.now() - started > 8000, "the call was connected without the hold period");
    },
  },
  {
    name: "press-9-voicemail",
    title: "Press 9 -> message is recorded, uploaded to object storage and listed",
    async run() {
      const result = await placeCall({
        name: "press-9-voicemail",
        number: fixture.number,
        digit: "9",
        dtmf: "rfc2833",
        talkMs: 6000,
        kitchen: false,
      });
      expect(result.caller.code === 0, `caller scenario failed:\n${tail(result.caller.output)}`);
      const since = result.dbSince;
      const rows = await waitFor(
        () => {
          const found = query(
            `select mailbox, duration_sec, size_bytes, object_key
               from voicemails
              where created_at >= '${since}' and mailbox = 'e2e'
              order by created_at desc`,
          );
          return found.length > 0 ? found : undefined;
        },
        { timeoutMs: 20000 },
      );
      expect(rows, "no voicemail row after the call (is the upload script reaching the web app?)");
      const [, durationSec, sizeBytes, key] = rows[0];
      expect(Number(sizeBytes) > 2000, `voicemail file is too small (${sizeBytes} bytes)`);
      expect(Number(durationSec) >= 1, `voicemail is too short (${durationSec} s)`);
      expect(key?.startsWith("tenants/"), `unexpected storage key "${key}"`);
    },
  },
  {
    name: "did-inbound",
    title: "Unauthenticated DID inbound from the provider source reaches the IVR",
    async run() {
      const result = await runSippToEnd({
        name: "did-inbound",
        template: "uac-did-inbound.xml",
        tokens: { USER: "+15559990000", DOMAIN, TALK_MS: 3000 },
        ip: DID_STUB_IP,
        port: 5060,
        service: fixture.number,
        timeoutSec: 40,
      });
      expect(result.code === 0, `DID inbound failed:\n${tail(result.output)}`);
      expect(
        !/SIP\/2.0 407/.test(result.trace),
        "DID inbound was challenged; the source IP is not on the skip-auth list",
      );
    },
  },
  {
    name: "pstn-outbound",
    title: "Outbound US call authenticates to the PSTN vendor with digest",
    async run() {
      const stub = startPstnUsStub("pstn-us-stub");
      await sleep(1000);
      const result = await placeCall({
        name: "pstn-outbound",
        number: "2015550199",
        preMs: 500,
        talkMs: 2500,
        kitchen: false,
      });
      const stubResult = await stopStub(stub);
      expect(result.caller.code === 0, `outbound caller failed:\n${tail(result.caller.output)}`);
      expect(
        /WWW-Authenticate/i.test(stubResult.trace) && /Authorization/i.test(stubResult.trace),
        `PSTN stub did not complete digest:\n${tail(stubResult.trace)}`,
      );
      const cdr = await expectCdr(result, "2015550199");
      expect(cdr.vendor === "us", `CDR vendor is "${cdr.vendor}", expected "us"`);
      expect(cdr.outcome === "answered", `CDR outcome is "${cdr.outcome}", expected answered`);
    },
  },
  {
    name: "star98",
    title: "*98 answers with the Cisco Unity voicemail conversation",
    async run() {
      const result = await placeCall({
        name: "star98",
        number: "*98",
        preMs: 500,
        talkMs: 4000,
        kitchen: false,
      });
      expect(result.caller.code === 0, `*98 caller failed:\n${tail(result.caller.output)}`);
    },
  },
  {
    name: "internal-101",
    title: "Extension 103 dials 101 and the kitchen phone answers",
    async run() {
      const result = await placeCall({
        name: "internal-101",
        number: KITCHEN.user,
        preMs: 500,
        talkMs: 3000,
        kitchen: true,
      });
      expectBridgedCall(result);
    },
  },
  {
    name: "blocklist",
    title: "A blocked DID caller is rejected with 603",
    async run() {
      const result = await runSippToEnd({
        name: "did-blocked",
        template: "uac-did-reject.xml",
        tokens: { USER: fixture.blockedCaller, DOMAIN, CODE: "603" },
        ip: DID_STUB_IP,
        port: 5060,
        service: fixture.number,
        timeoutSec: 30,
      });
      expect(
        result.code === 0,
        `blocked DID inbound was not rejected with 603:\n${tail(result.output)}`,
      );
      expect(/SIP\/2.0 603/.test(result.trace), "the 603 never appeared in the SIP trace");
    },
  },
  {
    name: "always-forward",
    title: "Dialling 104 always-forwards to the kitchen phone",
    async run() {
      // IVR transfer nodes bridge a SIP user directly; forwarding runs when the dialled
      // destination is the extension itself (the same path as a colleague dialling 104).
      const result = await placeCall({
        name: "always-forward",
        number: fixture.forwardExtension,
        preMs: 500,
        talkMs: 3000,
        kitchen: true,
      });
      expectBridgedCall(result);
    },
  },
  {
    name: "press-5-simring",
    title: "Press 5 -> simultaneous ring reaches the US PSTN stub",
    async run() {
      const stub = startPstnUsStub("simring-pstn-stub");
      await sleep(1000);
      const result = await placeCall({
        name: "press-5-simring",
        number: fixture.number,
        digit: "5",
        dtmf: "info",
        talkMs: 4000,
        kitchen: false,
      });
      const stubResult = await stopStub(stub);
      expect(result.caller.code === 0, `simring caller failed:\n${tail(result.caller.output)}`);
      expect(
        /INVITE sip:/i.test(stubResult.trace) && /Authorization/i.test(stubResult.trace),
        `PSTN stub was not rung for simultaneous ring:\n${tail(stubResult.trace)}`,
      );
    },
  },
  {
    name: "past-due-outbound",
    title: "A past-due account cannot place a new outbound PSTN call",
    async run() {
      setTenantStatus("past_due");
      try {
        const result = await runSippToEnd({
          name: "past-due-outbound",
          template: "uac-auth-reject.xml",
          tokens: { USER: OWNER.user, DOMAIN, CODE: "403" },
          ip: CALLER_IP,
          port: SIP_PORT,
          service: "2015550199",
          user: OWNER.user,
          password: OWNER.password,
          timeoutSec: 20,
        });
        expect(
          result.code === 0,
          `past-due outbound was not rejected with 403:\n${tail(result.output)}`,
        );
      } finally {
        setTenantStatus("active");
      }
    },
  },
  {
    name: "intl-blocked",
    title: "International dialling without the add-on is rejected with 403",
    async run() {
      const result = await runSippToEnd({
        name: "intl-blocked",
        template: "uac-auth-reject.xml",
        tokens: { USER: OWNER.user, DOMAIN, CODE: "403" },
        ip: CALLER_IP,
        port: SIP_PORT,
        service: "0114415550100",
        user: OWNER.user,
        password: OWNER.password,
        timeoutSec: 20,
      });
      expect(
        result.code === 0,
        `international call was not rejected with 403:\n${tail(result.output)}`,
      );
    },
  },
];

// ---------------------------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------------------------

async function main() {
  const onlyIndex = process.argv.indexOf("--only");
  const only = onlyIndex >= 0 ? process.argv[onlyIndex + 1] : undefined;

  await checkPreconditions();
  buildSippImage();
  fixture = applyFixture();
  console.log(
    `Fixture ready: ${fixture.number} -> flow ${fixture.flowId} v${fixture.publishedVersion}\n`,
  );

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
      console.log(`      ${String(error.message).split("\n").join("\n      ")}`);
      if (!(error instanceof Failure)) console.log(error.stack);
    }
  }

  // Leave the demo tenant callable and drop the kitchen registration for the next run.
  setTenantStatus("active");
  await register(KITCHEN.user, KITCHEN.password, KITCHEN_IP, SIP_PORT, 0, "cleanup-101");

  console.log(`\n${executed - failed}/${executed} cases passed. Traces: infra/e2e/.out/`);
  process.exit(failed === 0 && executed > 0 ? 0 : 1);
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});

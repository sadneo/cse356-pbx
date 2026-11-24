import { beforeAll, afterAll, afterEach, describe, expect, test, vi } from "vitest";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { RabbitMQContainer, type StartedRabbitMQContainer } from "@testcontainers/rabbitmq";
import { GenericContainer, Wait, type StartedTestContainer } from "testcontainers";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import { cp, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import { createServer as createHttpServer, request as proxyRequest } from "node:http";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import postgres from "postgres";
import { chromium, type Page } from "playwright";
import {
  hashPassword,
  provisioningClient,
  sipHa1,
  tokenHash,
} from "../packages/runtime/src/auth.ts";
import type { PublicApiOutputs } from "../packages/contracts/src/api.ts";
import catalog from "../services/catalog.json" with { type: "json" };
import { wav } from "../services/calls-media/test/wav-fixture.ts";
import { database } from "../packages/runtime/src/database.ts";
import { broker } from "../packages/runtime/src/messaging.ts";
import { storeAsset, sweepAssets } from "../services/calls-media/src/assets.ts";
import { objectStore } from "../services/calls-media/src/storage.ts";

import type { CallLegEnded } from "../packages/contracts/src/index.ts";
import { stripeFixture } from "../services/billing/test/stripe.ts";
import { didwwFixture } from "./didww.ts";
const stripe = stripeFixture();
const didww = didwwFixture();
const run = promisify(execFile);
const internalToken = "integration-only-internal-token";
const operatorPassword = "integration-only-operator-password";
const gatewayE2e = process.env.BILLING_GATEWAY_E2E === "1";
type Application = keyof typeof catalog;
type Service = {
  [Name in Application]: (typeof catalog)[Name]["databaseRole"] extends string ? Name : never;
}[Application];
const applications = Object.keys(catalog) as Application[];
const hasDatabase = (name: Application): name is Service => catalog[name].databaseRole !== null;
const services = applications.filter(hasDatabase);
const processes: ChildProcess[] = [];
const running = new Map<string, ChildProcess>();
const commands = new Map<string, { entry: string; env: NodeJS.ProcessEnv }>();
const urls = new Map<Application, string>();
const databases = new Map<Service, string>();
let deployed: string | undefined;
let pg: StartedPostgreSqlContainer;
let rabbit: StartedRabbitMQContainer;
let garage: StartedTestContainer;
let garageAdmin: string;
const garageToken = "integration-only-garage-admin-token";
const storageEnv = {
  S3_REGION: "garage",
  S3_BUCKET: "pbx-audio",
  S3_ACCESS_KEY_ID: "GK" + "a".repeat(24),
  S3_SECRET_ACCESS_KEY: "b".repeat(64),
};
let sql: ReturnType<typeof postgres>;
let ingress: ReturnType<typeof createHttpServer> | undefined;
let origin: string;
const logs: string[] = [];

function required<K, V>(values: Map<K, V>, key: K): V {
  const value = values.get(key);
  if (value === undefined) throw new Error(`Missing test fixture: ${key}`);
  return value;
}

afterEach(async ({ task }) => {
  if (task.result?.state === "fail") {
    console.error(logs.join(""));
    if (sql)
      console.error(
        await sql`SELECT 'pbx' AS module, published, count(*)::int FROM pbx.outbox GROUP BY published UNION ALL SELECT 'telephony', published, count(*)::int FROM telephony.outbox GROUP BY published`,
      );
  }
});

async function freePort() {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Could not allocate port");
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  return address.port;
}

const status = async (response: Promise<Response>) => (await response).status;
const json = async <T = unknown>(response: Promise<Response>) =>
  (await (await response).json()) as T;

async function eventually<T>(check: () => Promise<T>): Promise<T> {
  return vi.waitFor(check, { timeout: 15_000, interval: 100 });
}

async function startService(name: Application) {
  const { entry, env } = required(commands, name);
  // Billing's scheduled scans run only in its worker process.
  const args = name === "billing" ? [entry, "--worker"] : [entry];
  const child = spawn(process.execPath, args, { env, stdio: ["ignore", "pipe", "pipe"] });
  processes.push(child);
  running.set(name, child);
  child.stdout?.on("data", (chunk) => logs.push(`${name}: ${chunk}`));
  child.stderr?.on("data", (chunk) => logs.push(`${name}: ${chunk}`));
  try {
    await eventually(async () =>
      expect(await status(fetch(`${required(urls, name)}/readyz`))).toBe(200),
    );
  } catch (error) {
    throw new Error(`${name} failed to start:\n${logs.join("")}`, { cause: error });
  }
}

async function request(
  service: Application,
  path: string,
  options: {
    method?: string;
    token?: string;
    data?: unknown;
    headers?: Record<string, string>;
  } = {},
) {
  return fetch(`${required(urls, service)}${path}`, {
    method: options.method ?? (options.data ? "POST" : "GET"),
    headers: {
      ...(options.data || options.method === "DELETE"
        ? { "content-type": "application/json" }
        : {}),
      ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
      ...options.headers,
    },
    ...(options.data ? { body: JSON.stringify(options.data) } : {}),
  });
}

async function rpc(service: Application, method: string, json: unknown, token = internalToken) {
  return request(service, `/internal/rpc/${method}`, { token, data: { json } });
}

async function withPage(run: (page: Page) => Promise<void>, timeout?: number) {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    if (timeout) page.setDefaultTimeout(timeout);
    await run(page);
  } finally {
    await browser.close();
  }
}

// Stands in for a confirmed first payment; the gateway E2E tests cover the real path.
async function activate(businessId: string, paidThrough = new Date(Date.now() + 7 * 86_400_000)) {
  await sql`INSERT INTO billing.accounts (business_id, status, timezone, paid_through, signed_up_at)
    VALUES (${businessId}, 'active', 'America/New_York', ${paidThrough}, now())`;
}

async function signup(email: string, paid = true) {
  const response = await request("identity", "/api/v1/auth/signup", {
    data: {
      businessName: "Test business",
      name: "Admin",
      timezone: "America/New_York",
      email,
      password: "a-secure-test-password",
    },
  });
  expect(response.status).toBe(201);
  expect(response.headers.get("set-cookie")).toContain("HttpOnly");
  const session = (await response.json()) as PublicApiOutputs["auth"]["signup"];
  if (paid) await activate(session.actor.businessId);
  return session;
}

async function signupWithPlan(email: string) {
  const session = await signup(email, false);
  await purchaseSignupPlan(session.token);
  return session;
}

async function purchaseSignupPlan(token: string) {
  const response = await request("billing", "/api/v1/billing/setup-intents", {
    token,
    data: {},
  });
  expect(response.status).toBe(200);
  const setup = (await response.json()) as PublicApiOutputs["setupIntents"]["create"];
  stripe.confirm(setup.setupIntentId);
  // The worker can claim the payment first; reconcile the same setup until it settles.
  await eventually(async () => {
    const payment = await request(
      "billing",
      `/api/v1/billing/setup-intents/${setup.setupIntentId}/complete`,
      { token, data: {} },
    );
    expect(await payment.json()).toMatchObject({ status: "active" });
  });
}

async function upload(path: string, token: string, bytes = wav(), type = "audio/wav") {
  return fetch(`${required(urls, "calls-media")}${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": type },
    body: bytes,
  });
}

async function restartService(name: Application) {
  const child = required(running, name);
  const exited = once(child, "exit");
  child.kill("SIGTERM");
  await exited;
  await startService(name);
}

async function producerUpload(
  path: string,
  bytes = wav(),
  endpoint = required(urls, "calls-media"),
) {
  return fetch(`${endpoint}${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${internalToken}`, "content-type": "audio/wav" },
    body: bytes,
  });
}
async function postCall(businessId: string, sessionId: string) {
  expect(
    await status(
      request("telephony", "/internal/freeswitch/cdr", {
        token: internalToken,
        data: {
          variables: {
            uuid: randomUUID(),
            pbx_session_id: sessionId,
            pbx_business_id: businessId,
            pbx_direction: "internal",
            pbx_external: "false",
            sip_from_user: "101",
            destination_number: "102",
            start_epoch: "1700000000",
            end_epoch: "1700000020",
            billsec: "0",
          },
        },
      }),
    ),
  ).toBe(202);
}

async function registerTestCard(token: string) {
  const response = await request("billing", "/api/v1/billing/setup-intents", {
    token,
    data: { replace: true },
  });
  expect(response.status).toBe(200);
  const setup = (await response.json()) as PublicApiOutputs["setupIntents"]["create"];
  const method = stripe.confirm(setup.setupIntentId);
  // Later-purchase fixtures start after signup; its payment path has separate coverage.
  await sql`INSERT INTO billing.invoices
    (id, business_id, kind, period_start, period_end, created_at, total_cents, status,
     gateway_customer_id, setup_intent_id, payment_method_id, paid_at)
    SELECT gen_random_uuid(), business_id, 'signup', signed_up_at, paid_through, now(), 0, 'paid',
      gateway_customer_id, setup_intent_id, ${method.id}, now()
    FROM billing.accounts a WHERE setup_intent_id = ${setup.setupIntentId}
      AND NOT EXISTS (SELECT 1 FROM billing.invoices i WHERE i.business_id = a.business_id AND i.kind = 'signup' AND i.status = 'paid')
    ON CONFLICT DO NOTHING`;
  expect(
    await status(
      request("billing", `/api/v1/billing/setup-intents/${setup.setupIntentId}/complete`, {
        token,
        data: {},
      }),
    ),
  ).toBe(200);
  return method;
}

beforeAll(async () => {
  await run("pnpm", ["build"]);
  const operatorPasswordHash = await hashPassword(operatorPassword);
  // Run only deployment artifacts, without access to workspace node_modules.
  deployed = await mkdtemp(join(tmpdir(), "pbx-integration-"));
  [pg, rabbit] = await Promise.all([
    new PostgreSqlContainer("postgres:18-alpine").withDatabase("pbx").start(),
    new RabbitMQContainer("rabbitmq:4.2-alpine").start(),
  ]);
  garage = await new GenericContainer(
    "docker.io/dxflrs/garage:v2.5.0@sha256:23b16d34e0348d9aca9b960a7429a7e6d494974b5288bfb8f6c3ab856895f71e",
  )
    .withHostname("garage-test")
    // Fixed host ports keep the published addresses stable across container restarts.
    .withExposedPorts(
      { container: 3900, host: await freePort() },
      { container: 3903, host: await freePort() },
    )
    .withCopyContentToContainer([
      {
        target: "/etc/garage.toml",
        content: `
metadata_dir = "/tmp/garage/meta"
data_dir = "/tmp/garage/data"
db_engine = "sqlite"
replication_factor = 1
rpc_bind_addr = "127.0.0.1:3901"
rpc_public_addr = "127.0.0.1:3901"
rpc_secret = "${"c".repeat(64)}"
[s3_api]
api_bind_addr = "0.0.0.0:3900"
s3_region = "garage"
root_domain = ".s3.garage.test"
[admin]
api_bind_addr = "0.0.0.0:3903"
admin_token = "${garageToken}"
`,
      },
    ])
    .withWaitStrategy(
      Wait.forHttp("/v2/GetClusterStatus", 3903)
        .withHeaders({ authorization: `Bearer ${garageToken}` })
        .forStatusCode(200),
    )
    .start();
  garageAdmin = `http://${garage.getHost()}:${garage.getMappedPort(3903)}`;
  sql = postgres(pg.getConnectionUri(), { max: 1 });
  await new Promise<void>((resolve) => stripe.server.listen(0, "127.0.0.1", resolve));
  const stripeAddress = stripe.server.address();
  if (!stripeAddress || typeof stripeAddress === "string")
    throw new Error("Invalid Stripe fixture address");
  const stripeUrl = `http://127.0.0.1:${stripeAddress.port}`;
  await new Promise<void>((resolve) => didww.server.listen(0, "127.0.0.1", resolve));
  const didwwAddress = didww.server.address();
  if (!didwwAddress || typeof didwwAddress === "string")
    throw new Error("Invalid DIDWW fixture address");
  const didwwUrl = `http://127.0.0.1:${didwwAddress.port}/v3`;
  const ingressPort = await freePort();
  origin = `http://127.0.0.1:${ingressPort}`;
  await sql`CREATE EXTENSION pg_trgm`;
  await sql`CREATE ROLE pbx_kamailio LOGIN NOINHERIT PASSWORD 'integration-only-password'`;
  for (const name of services) {
    await sql.unsafe(
      `CREATE ROLE ${catalog[name].databaseRole} LOGIN NOINHERIT PASSWORD 'integration-only-password'`,
    );
    await sql.unsafe(
      `CREATE SCHEMA ${name.replaceAll("-", "_")} AUTHORIZATION ${catalog[name].databaseRole}`,
    );
    const url = new URL(pg.getConnectionUri());
    url.username = catalog[name].databaseRole;
    url.password = "integration-only-password";
    databases.set(name, url.toString());
    const port = await freePort();
    urls.set(name, `http://127.0.0.1:${port}`);
  }
  for (const name of applications) {
    if (!hasDatabase(name)) urls.set(name, `http://127.0.0.1:${await freePort()}`);
    const directory = join(deployed, name);
    await cp(`${catalog[name].path}/dist`, directory, {
      recursive: true,
    });
    const entry = join(directory, "main.mjs");
    const env = {
      ...process.env,
      ...(hasDatabase(name) ? { DATABASE_URL: required(databases, name) } : {}),
      AMQP_URL: rabbit.getAmqpUrl(),
      INTERNAL_TOKEN: internalToken,
      IDENTITY_URL: required(urls, "identity"),
      BILLING_URL: required(urls, "billing"),
      PBX_URL: required(urls, "pbx"),
      PROVISIONING_URL: required(urls, "provisioning"),
      CALLS_MEDIA_URL: required(urls, "calls-media"),
      PUBLIC_ORIGIN: origin,
      OPERATOR_PASSWORD_HASH: name === "identity" ? operatorPasswordHash : undefined,
      STRIPE_API_URL: gatewayE2e ? process.env.STRIPE_API_URL : stripeUrl,
      STRIPE_JS_URL: gatewayE2e ? process.env.STRIPE_JS_URL : undefined,
      STRIPE_SECRET_KEY: gatewayE2e ? process.env.STRIPE_SECRET_KEY : "integration-only-stripe-key",
      STRIPE_PUBLIC_KEY: gatewayE2e ? process.env.STRIPE_PUBLIC_KEY : "pk_integration_only",
      DIDWW_URL: didwwUrl,
      DIDWW_TRUNK_ID: "trunk-test",
      DIDWW_API_KEY: "integration-only-didww-key",
      SIP_REALM: "sip.example.test",
      SIP_WS_URL: "wss://sip.example.test:8443",
      PORT: new URL(required(urls, name)).port,
      ...(name === "calls-media"
        ? { ...storageEnv, S3_ENDPOINT: `http://${garage.getHost()}:${garage.getMappedPort(3900)}` }
        : {}),
    };
    if (name === "calls-media") {
      for (let attempt = 0; attempt < 2; attempt++)
        await run(process.execPath, [entry, "--configure-storage"], {
          env: {
            ...storageEnv,
            GARAGE_ADMIN_URL: garageAdmin,
            GARAGE_ADMIN_TOKEN: garageToken,
            GARAGE_LAYOUT: JSON.stringify([
              { hostname: "garage-test", zone: "test", capacityBytes: 1000000000 },
            ]),
          },
        });
      await eventually(async () => expect(await status(fetch(`${garageAdmin}/health`))).toBe(200));
    }
    if (hasDatabase(name)) {
      await run(process.execPath, [entry, "--migrate"], { env });
      if (name === "telephony") {
        await run(process.execPath, [entry, "--configure-kamailio"], { env });
        await run(process.execPath, [entry, "--configure-kamailio"], { env });
      }
      // Re-running migrations is a supported deployment operation.
      await run(process.execPath, [entry, "--migrate"], { env });
    }
    commands.set(name, { entry, env });
    await startService(name);
  }
  // A test-only same-origin ingress, matching the production API ownership routes.
  ingress = createHttpServer((request, response) => {
    const path = request.url ?? "/";
    const owner: Application = /^\/api\/v1\/operator\/billing(?:\/|\?|$)/.test(path)
      ? "billing"
      : /^\/api\/v1\/(auth|users|support|operator)(?:\/|\?|$)/.test(path)
        ? "identity"
        : /^\/api\/v1\/(extensions|call-features|number-routes|caller-blocklist|me\/softphone)(?:\/|\?|$)/.test(
              path,
            )
          ? "pbx"
          : /^\/api\/v1\/(calls|audio-assets|recordings|mailboxes|voicemail-messages)(?:\/|\?|$)/.test(
                path,
              )
            ? "calls-media"
            : /^\/api\/v1\/billing(?:\/|\?|$)/.test(path)
              ? "billing"
              : /^\/api\/v1\/numbers(?:\/|\?|$)/.test(path)
                ? "provisioning"
                : "web";
    const upstream = proxyRequest(
      new URL(path, required(urls, owner)),
      {
        method: request.method,
        headers: request.headers,
      },
      (incoming) => {
        response.writeHead(incoming.statusCode ?? 502, incoming.headers);
        incoming.pipe(response);
      },
    );
    upstream.on("error", () => {
      response.writeHead(502);
      response.end();
    });
    request.pipe(upstream);
  });
  await new Promise<void>((resolve) => ingress?.listen(ingressPort, "127.0.0.1", resolve));
}, 120_000);

afterAll(async () => {
  if (ingress) {
    ingress.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      ingress?.close((error) => (error ? reject(error) : resolve())),
    );
  }
  for (const child of processes) child.kill("SIGTERM");
  await Promise.all(
    processes.map(
      (child) =>
        new Promise<void>((resolve) => {
          if (child.exitCode !== null || child.signalCode !== null) resolve();
          else child.once("exit", () => resolve());
        }),
    ),
  );
  stripe.server.closeAllConnections();
  didww.server.closeAllConnections();
  await Promise.all([
    new Promise<void>((r) => stripe.server.close(() => r())),
    new Promise<void>((r) => didww.server.close(() => r())),
  ]);
  await sql?.end();
  await Promise.all([pg?.stop(), rabbit?.stop(), garage?.stop()]);
  if (deployed) await rm(deployed, { recursive: true, force: true });
});

describe("deployed workspace slice", () => {
  test("routes phone numbers, forwarding, ring groups, and IVR menus through dialplan callbacks", async () => {
    const owner = await signupWithPlan("call-features@example.test");
    const businessId = owner.actor.businessId;
    const post = (path: string, data: unknown, method = "POST") =>
      request("pbx", path, { token: owner.token, method, data });
    for (const number of ["101", "102"])
      expect(
        await status(post("/api/v1/extensions", { number, displayName: `Ext ${number}` })),
      ).toBe(201);
    const extensions = await json<PublicApiOutputs["extensions"]["list"]>(
      request("pbx", "/api/v1/extensions", { token: owner.token }),
    );
    const ext101 = extensions.find((extension) => extension.number === "101")!;

    // Destinations must exist.
    expect(
      await status(post(`/api/v1/extensions/${ext101.id}`, { forwardNoAnswer: "200" }, "PATCH")),
    ).toBe(400);
    const group = {
      name: "Sales",
      config: {
        kind: "ring_group",
        strategy: "simultaneous",
        members: [
          { number: "101", seconds: 15 },
          { number: "102", seconds: 15 },
        ],
        noAnswerDestination: null,
      },
    };
    const createdGroup = await post("/api/v1/call-features", group);
    expect(createdGroup.status).toBe(201);
    const groupId = ((await createdGroup.json()) as PublicApiOutputs["callFeatures"]["create"]).id;
    // Nested menus: a digit routes to a numberless submenu by id.
    const createdSubmenu = await post("/api/v1/call-features", {
      name: "Support menu",
      config: {
        kind: "ivr_menu",
        entries: { "0": "101" },
        timeoutSeconds: 5,
        repeats: 1,
        timeoutDestination: null,
        invalidDestination: null,
      },
    });
    expect(createdSubmenu.status).toBe(201);
    const submenuId = ((await createdSubmenu.json()) as PublicApiOutputs["callFeatures"]["create"])
      .id;
    const menu = {
      name: "Main menu",
      config: {
        kind: "ivr_menu",
        entries: { "1": groupId, "2": submenuId },
        timeoutSeconds: 5,
        repeats: 0,
        timeoutDestination: "101",
        invalidDestination: null,
      },
    };
    const createdMenu = await post("/api/v1/call-features", menu);
    expect(createdMenu.status).toBe(201);
    const menuId = ((await createdMenu.json()) as PublicApiOutputs["callFeatures"]["create"]).id;
    expect(
      await status(
        post(
          `/api/v1/call-features/${menuId}`,
          { ...menu, config: { ...menu.config, timeoutDestination: menuId } },
          "PATCH",
        ),
      ),
    ).toBe(400);
    expect(await status(post("/api/v1/extensions", { number: "101", displayName: "Taken" }))).toBe(
      409,
    );
    // Forward targets may be extension numbers or feature ids.
    expect(
      await status(
        post(
          `/api/v1/extensions/${ext101.id}`,
          { forwardNoAnswer: groupId, forwardBusy: menuId },
          "PATCH",
        ),
      ),
    ).toBe(200);

    const url = new URL(pg.getConnectionUri());
    url.username = "pbx_kamailio";
    url.password = "integration-only-password";
    const adapter = postgres(url.toString(), { max: 1 });
    try {
      await eventually(async () => {
        const rows =
          await adapter`SELECT number, username, forward_always, bridge FROM telephony.kamailio_dial WHERE business_id=${businessId} ORDER BY number`;
        expect(
          rows.map((row) => [row.number, row.username === "", row.forward_always, row.bridge]),
        ).toEqual([
          ["101", false, 0, 0],
          ["102", false, 0, 0],
        ]);
      });
    } finally {
      await adapter.end();
    }
    await eventually(async () =>
      expect(
        await sql`SELECT forward_no_answer, forward_busy FROM telephony.sip_directory WHERE id = ${ext101.id}`,
      ).toEqual([{ forward_no_answer: groupId, forward_busy: menuId }]),
    );

    // FreeSWITCH carries pbx_business_id from the first Telephony step into later transfers.
    const dialplan = async (params: Record<string, string>) =>
      (
        await fetch(`${required(urls, "telephony")}/internal/freeswitch/xml`, {
          method: "POST",
          headers: {
            authorization: `Basic ${Buffer.from(`freeswitch:${internalToken}`).toString("base64")}`,
            "content-type": "application/x-www-form-urlencoded",
          },
          body: new URLSearchParams({
            section: "dialplan",
            ...(params["Caller-Context"] === "public"
              ? {}
              : { variable_pbx_business_id: businessId }),
            ...params,
          }),
        })
      ).text();
    const business = `business_${businessId}`;
    const diverted = {
      "Caller-Context": "public",
      "Caller-Destination-Number": "101",
      "variable_sip_h_X-PBX-Business": businessId,
      "variable_sip_h_X-PBX-Reason": "noanswer",
    };
    expect(await dialplan(diverted)).toContain(`data="feature_${groupId} XML ${business}"`);
    expect(await dialplan({ ...diverted, "variable_sip_h_X-PBX-Reason": "busy" })).toContain(
      `data="feature_${menuId} XML ${business}"`,
    );
    expect(
      await dialplan({ ...diverted, "variable_sip_h_X-PBX-Business": randomUUID() }),
    ).toContain("not found");
    expect(await dialplan({ ...diverted, "variable_sip_h_X-PBX-Reason": "spoofed" })).toContain(
      "not found",
    );
    const ringing = await dialplan({
      "Caller-Context": business,
      "Caller-Destination-Number": `feature_${groupId}`,
    });
    expect(ringing).toContain("sofia/internal/101@${pbx_kamailio},");
    expect(ringing).toContain("sofia/internal/102@${pbx_kamailio}");
    expect(
      await dialplan({
        "Caller-Context": business,
        "Caller-Destination-Number": `feature_${groupId}`,
        variable_pbx_business_id: randomUUID(),
      }),
    ).toContain("CALL_REJECTED");
    expect(
      await dialplan({
        "Caller-Context": business,
        "Caller-Destination-Number": `ivr_${menuId}_result`,
        variable_pbx_digit: "1",
      }),
    ).toContain(`data="feature_${groupId} XML ${business}"`);
    expect(
      await dialplan({
        "Caller-Context": business,
        "Caller-Destination-Number": `ivr_${menuId}_result`,
      }),
    ).toContain(`data="101 XML ${business}"`);
    expect(
      await dialplan({
        "Caller-Context": business,
        "Caller-Destination-Number": `ivr_${menuId}_result`,
        variable_pbx_digit: "2",
      }),
    ).toContain(`data="feature_${submenuId} XML ${business}"`);
    // Entering a submenu starts its own repeat count.
    const submenu = await dialplan({
      "Caller-Context": business,
      "Caller-Destination-Number": `feature_${submenuId}`,
      variable_pbx_ivr_tries: "3",
    });
    expect(submenu).toContain('data="pbx_ivr_tries=0"');
    expect(submenu).toContain(`ivr_${submenuId}_result XML ${business}`);

    // The DID provider's calls carry no business; the number's current owner picks its route.
    // Telephony's number projection is seeded directly; the number lifecycle test covers events.
    const numberId = randomUUID();
    const did = "+16315550931";
    await sql`INSERT INTO provisioning.numbers (id, business_id, e164, kind, didww_did_id, next_attempt_at)
      VALUES (${numberId}, ${businessId}, ${did}, 'local', ${randomUUID()}, now() + interval '1 day')`;
    await sql`INSERT INTO telephony.numbers (id, business_id, e164, status, revision)
      VALUES (${numberId}, ${businessId}, ${did}, 'active', 1)`;
    const incoming = { "Caller-Context": "public", "Caller-Destination-Number": did };
    expect(await dialplan(incoming)).toContain("not found");
    const setRoute = (id: string, destination: string | null) =>
      post(`/api/v1/number-routes/${id}`, { destination }, "PATCH");
    expect(await status(setRoute(randomUUID(), menuId))).toBe(404);
    expect(await status(setRoute(numberId, randomUUID()))).toBe(400);
    expect(await status(setRoute(numberId, menuId))).toBe(200);
    expect(
      await json(request("pbx", "/api/v1/number-routes", { token: owner.token })),
    ).toMatchObject([{ id: numberId, destination: menuId }]);
    const answered = await eventually(async () => {
      const xml = await dialplan(incoming);
      expect(xml).toContain(`data="feature_${menuId} XML ${business}"`);
      return xml;
    });
    expect(answered).toContain('data="pbx_direction=incoming"');
    expect(answered).toContain(`data="pbx_did=${did}"`);
    expect(await dialplan({ ...incoming, "Caller-Destination-Number": "+16315550932" })).toContain(
      "not found",
    );
    // A route left behind by the number's previous owner does not apply after resale.
    await sql`UPDATE telephony.numbers SET business_id = ${randomUUID()} WHERE id = ${numberId}`;
    expect(await dialplan(incoming)).toContain("not found");
    await sql`UPDATE telephony.numbers SET business_id = ${businessId}, release_at = now() - interval '1 second' WHERE id = ${numberId}`;
    expect(await dialplan(incoming)).toContain("not found");
    await sql`UPDATE telephony.numbers SET release_at = NULL WHERE id = ${numberId}`;

    // Listed callers are rejected and recorded as blocked; others still reach the route.
    expect(
      await status(post("/api/v1/caller-blocklist", { numbers: ["5555550123"] }, "PATCH")),
    ).toBe(400);
    expect(
      await status(
        post("/api/v1/caller-blocklist", { numbers: ["+15555550123", "+15555550123"] }, "PATCH"),
      ),
    ).toBe(200);
    expect(
      await json(request("pbx", "/api/v1/caller-blocklist", { token: owner.token })),
    ).toMatchObject({ businessId, numbers: ["+15555550123"], revision: 1 });
    const fromBlocked = { ...incoming, "Caller-Caller-ID-Number": "15555550123" };
    await eventually(async () =>
      expect(await dialplan(fromBlocked)).toContain('data="pbx_outcome=blocked"'),
    );
    expect(await dialplan({ ...incoming, "Caller-Caller-ID-Number": "15555550124" })).toContain(
      `data="feature_${menuId} XML ${business}"`,
    );

    // Business hours pick a destination by the time of the call in the business's time zone.
    await eventually(async () =>
      expect(
        await sql`SELECT timezone FROM telephony.billing_accounts WHERE business_id = ${businessId}`,
      ).toEqual([{ timezone: "America/New_York" }]),
    );
    const schedule = async (hours: { day: string; open: string; close: string }[]) => {
      const created = await post("/api/v1/call-features", {
        name: `Hours ${hours.length}`,
        config: { kind: "schedule", hours, openDestination: menuId, closedDestination: "vm:101" },
      });
      expect(created.status).toBe(201);
      return ((await created.json()) as PublicApiOutputs["callFeatures"]["create"]).id;
    };
    expect(
      await status(
        post("/api/v1/call-features", {
          name: "Backwards",
          config: {
            kind: "schedule",
            hours: [{ day: "mon", open: "17:00", close: "09:00" }],
            openDestination: null,
            closedDestination: null,
          },
        }),
      ),
    ).toBe(400);
    const alwaysOpen = await schedule(
      ["mon", "tue", "wed", "thu", "fri", "sat", "sun"].map((day) => ({
        day,
        open: "00:00",
        close: "24:00",
      })),
    );
    const alwaysClosed = await schedule([]);
    await eventually(async () => {
      expect(
        await dialplan({
          "Caller-Context": business,
          "Caller-Destination-Number": `feature_${alwaysOpen}`,
        }),
      ).toContain(`data="feature_${menuId} XML ${business}"`);
      expect(
        await dialplan({
          "Caller-Context": business,
          "Caller-Destination-Number": `feature_${alwaysClosed}`,
        }),
      ).toContain(`data="vm_101 XML ${business}"`);
    });
    for (const id of [alwaysOpen, alwaysClosed])
      expect(await status(post(`/api/v1/call-features/${id}`, {}, "DELETE"))).toBe(200);

    expect(await status(setRoute(numberId, null))).toBe(200);
    await eventually(async () => expect(await dialplan(incoming)).toContain("not found"));

    // Deleting a feature clears the forwarding and menu digit that routed to it.
    expect(await status(post(`/api/v1/call-features/${groupId}`, {}, "DELETE"))).toBe(200);
    const afterDelete = await json<PublicApiOutputs["extensions"]["list"]>(
      request("pbx", "/api/v1/extensions", { token: owner.token }),
    );
    expect(afterDelete.find((extension) => extension.id === ext101.id)).toMatchObject({
      forwardNoAnswer: null,
      forwardBusy: menuId,
    });
    const menus = await json<PublicApiOutputs["callFeatures"]["list"]>(
      request("pbx", "/api/v1/call-features", { token: owner.token }),
    );
    expect(menus.find((feature) => feature.id === menuId)?.config).toMatchObject({
      entries: { "2": submenuId },
    });
    await eventually(async () =>
      expect(
        await dialplan({
          "Caller-Context": business,
          "Caller-Destination-Number": `feature_${groupId}`,
        }),
      ).toContain("not found"),
    );
    // An older snapshot delivered after the deletion must not recreate the feature.
    const replayId = randomUUID();
    await sql`INSERT INTO pbx.outbox (id, type, aggregate_id, aggregate_version, payload)
      SELECT ${replayId}, type, aggregate_id, aggregate_version, payload
      FROM pbx.outbox WHERE aggregate_id = ${groupId} AND aggregate_version = 1 LIMIT 1`;
    await eventually(async () =>
      expect((await sql`SELECT id FROM telephony.inbox WHERE id = ${replayId}`).length).toBe(1),
    );
    expect(
      await dialplan({
        "Caller-Context": business,
        "Caller-Destination-Number": `feature_${groupId}`,
      }),
    ).toContain("not found");
  });

  test("FreeSWITCH plays stored greetings and runs voicemail through Telephony", async () => {
    const owner = await signupWithPlan("voicemail-flow@example.test");
    const businessId = owner.actor.businessId;
    const basic = `Basic ${Buffer.from(`freeswitch:${internalToken}`).toString("base64")}`;
    const telephony = required(urls, "telephony");
    const freeswitch = async (path: string, params: Record<string, string>) =>
      (
        await fetch(`${telephony}${path}`, {
          method: "POST",
          headers: {
            authorization: basic,
            "content-type": "application/x-www-form-urlencoded",
          },
          body: new URLSearchParams(params),
        })
      ).text();
    const dialplan = (params: Record<string, string>) =>
      freeswitch("/internal/freeswitch/xml", {
        section: "dialplan",
        ...(params["Caller-Context"] === "public" ? {} : { variable_pbx_business_id: businessId }),
        ...params,
      });
    const greeting = wav({ dataBytes: 8000 });
    const uploaded = await upload("/api/v1/audio-assets?name=Welcome", owner.token, greeting);
    expect(uploaded.status).toBe(201);
    const { id: greetingId } = (await uploaded.json()) as { id: string };
    const extension = await json<{ id: string; sipUsername: string }>(
      request("pbx", "/api/v1/extensions", {
        token: owner.token,
        data: { number: "101", displayName: "Front desk" },
      }),
    );
    const menu = await request("pbx", "/api/v1/call-features", {
      token: owner.token,
      data: {
        name: "Main menu",
        config: {
          kind: "ivr_menu",
          entries: { "9": "vm:101" },
          timeoutSeconds: 5,
          repeats: 0,
          timeoutDestination: null,
          invalidDestination: null,
          greetingAssetId: greetingId,
        },
      },
    });
    expect(menu.status).toBe(201);
    const { id: menuId } = (await menu.json()) as { id: string };

    // The menu greeting is a signed Telephony URL that streams the uploaded WAV.
    const entry = await eventually(async () => {
      const xml = await dialplan({
        "Caller-Context": `business_${businessId}`,
        "Caller-Destination-Number": `feature_${menuId}`,
      });
      expect(xml).toContain("play_and_get_digits");
      return xml;
    });
    const greetingUrl = /(http:\/\/[^ ]+\/asset\/[^ ]+\.wav)/.exec(entry)?.[1];
    expect(greetingUrl).toBeDefined();
    const played = await fetch(greetingUrl!);
    expect(played.status).toBe(200);
    expect(Buffer.from(await played.arrayBuffer())).toEqual(greeting);
    expect(await status(fetch(greetingUrl!.replace("/asset/", "/message/")))).toBe(401);
    // Digit 9 leaves a message for 101, whose box plays the stock prompt without a greeting.
    expect(
      await dialplan({
        "Caller-Context": `business_${businessId}`,
        "Caller-Destination-Number": `ivr_${menuId}_result`,
        variable_pbx_digit: "9",
      }),
    ).toContain(`data="vm_101 XML business_${businessId}"`);
    const deposit = await eventually(async () => {
      const xml = await dialplan({
        "Caller-Context": `business_${businessId}`,
        "Caller-Destination-Number": "vm_101",
        "Caller-Caller-ID-Number": "+1 555",
      });
      expect(xml).toContain("vm-person.wav");
      return xml;
    });
    expect(deposit).toContain(
      `/var/spool/pbx/voicemail-messages/businessId=${businessId}&amp;mailboxId=${extension.id}&amp;`,
    );
    expect(deposit).toContain("caller=%2B1%20555");

    // *98 opens the caller's own mailbox and walks it through the httapi conversation.
    const message = await producerUpload(
      `/internal/voicemail-messages?businessId=${businessId}&mailboxId=${extension.id}&producerMessageId=${randomUUID()}&caller=102&receivedAt=2026-11-12T12:00:00Z`,
    );
    expect(message.status).toBe(201);
    const { id: messageId } = (await message.json()) as { id: string };
    const check = await dialplan({
      "Caller-Context": "public",
      "Caller-Destination-Number": "*98",
      "variable_sip_h_X-PBX-Business": businessId,
      "variable_sip_h_X-PBX-Caller": extension.sipUsername,
      "variable_sip_h_X-PBX-Extension": extension.id,
      "Caller-Caller-ID-Number": extension.sipUsername,
    });
    expect(check).toContain(`pbx_mailbox_id=${extension.id}`);
    expect(check).toContain('data="pbx_caller=101"');
    expect(check).toContain('data="pbx_direction=internal"');
    expect(check).toContain(`data="pbx_extension_id=${extension.id}"`);
    const session = { pbx_business_id: businessId, pbx_mailbox_id: extension.id };
    const params = (xml: string) =>
      Object.fromEntries(
        [
          ...(/<params>(.*?)<\/params>/s.exec(xml)?.[1] ?? "").matchAll(/<(\w+)>([^<]*)<\/\1>/g),
        ].map(([, key = "", value = ""]) => [key, value]),
      );
    const greeted = await freeswitch("/internal/freeswitch/voicemail", session);
    expect(greeted).toContain("vm-you_have.wav!digits/1.wav!");
    const playing = await freeswitch("/internal/freeswitch/voicemail", {
      ...session,
      ...params(greeted),
      menu: "1",
    });
    const messageUrl = /file="(http:[^"]+\/message\/[^"]+\.wav)"/.exec(playing)?.[1];
    expect(messageUrl).toContain(messageId);
    expect(await status(fetch(messageUrl!))).toBe(200);
    await freeswitch("/internal/freeswitch/voicemail", {
      ...session,
      ...params(playing),
      during: "3",
    });
    for (const folder of ["new", "saved"])
      expect(
        await json(
          request("calls-media", `/api/v1/mailboxes/${extension.id}/messages?folder=${folder}`, {
            token: owner.token,
          }),
        ),
      ).toMatchObject({ items: [] });
    expect(await status(fetch(messageUrl!))).toBe(404);
  });

  test("missing S3 settings preserve startup, readiness, and call history while audio uploads return 503", async () => {
    const a = await signup("audio-unconfigured@example.test");
    const command = required(commands, "calls-media"),
      port = await freePort(),
      endpoint = `http://127.0.0.1:${port}`;
    const child = spawn(process.execPath, [command.entry], {
      env: {
        ...command.env,
        PORT: String(port),
        S3_ENDPOINT: "",
        S3_REGION: "",
        S3_BUCKET: "",
        S3_ACCESS_KEY_ID: "",
        S3_SECRET_ACCESS_KEY: "",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    processes.push(child);
    child.stderr?.on("data", (chunk) => logs.push(`unconfigured-calls-media: ${chunk}`));
    try {
      await eventually(async () => expect(await status(fetch(`${endpoint}/readyz`))).toBe(200));
      const headers = { authorization: `Bearer ${a.token}` };
      expect(await status(fetch(`${endpoint}/api/v1/calls`, { headers }))).toBe(200);
      expect(await status(fetch(`${endpoint}/api/v1/calls/${randomUUID()}`, { headers }))).toBe(
        404,
      );
      expect(
        await status(
          fetch(`${endpoint}/api/v1/audio-assets`, {
            method: "POST",
            headers: { ...headers, "content-type": "audio/wav" },
            body: wav(),
          }),
        ),
      ).toBe(503);
      expect(await json(fetch(`${endpoint}/api/v1/audio-assets`, { headers }))).toMatchObject({
        items: [],
      });
    } finally {
      const exited = once(child, "exit");
      child.kill("SIGTERM");
      await exited;
    }
  });
  test("replayed and foreign extension snapshots cannot undo a newer mailbox assignment", async () => {
    const a = await signupWithPlan("vm-replay@example.test");
    const ext = await json<{ id: string; revision: number }>(
      request("pbx", "/api/v1/extensions", {
        token: a.token,
        data: { number: "101", displayName: "Replay" },
      }),
    );
    let snapshot: unknown;
    await eventually(async () => {
      const [row] =
        await sql`SELECT payload, published FROM pbx.outbox WHERE aggregate_id = ${ext.id}`;
      expect(row?.published).toBe(true);
      snapshot = row!.payload;
      expect(
        await sql`SELECT revision, assigned_user_id FROM calls_media.voicemail_mailboxes WHERE id = ${ext.id}`,
      ).toMatchObject([{ revision: ext.revision, assigned_user_id: null }]);
    });
    await request("pbx", `/api/v1/extensions/${ext.id}`, {
      token: a.token,
      method: "PATCH",
      data: { assignedUserId: a.actor.userId },
    });
    const assigned = [{ revision: ext.revision + 1, assigned_user_id: a.actor.userId }];
    await eventually(async () =>
      expect(
        await sql`SELECT revision, assigned_user_id FROM calls_media.voicemail_mailboxes WHERE id = ${ext.id}`,
      ).toMatchObject(assigned),
    );
    vi.stubEnv("AMQP_URL", rabbit.getAmqpUrl());
    const { connection, channel } = await broker();
    vi.unstubAllEnvs();
    connection.removeAllListeners("close");
    try {
      const replays = [randomUUID(), randomUUID(), randomUUID()];
      for (const [index, id] of replays.entries())
        await new Promise<void>((resolve, reject) =>
          channel.publish(
            "pbx.events",
            "extension.upserted",
            Buffer.from(
              JSON.stringify({
                id,
                type: "extension.upserted",
                contractVersion: 1,
                aggregateId: ext.id,
                aggregateVersion: index === 2 ? 99 : ext.revision,
                occurredAt: new Date().toISOString(),
                payload:
                  index === 2
                    ? { ...(snapshot as object), businessId: randomUUID(), revision: 99 }
                    : snapshot,
              }),
            ),
            { persistent: true },
            (error) => (error ? reject(error) : resolve()),
          ),
        );
      await eventually(async () =>
        expect(
          await sql`SELECT id FROM calls_media.inbox WHERE id IN ${sql(replays)}`,
        ).toHaveLength(3),
      );
    } finally {
      await connection.close();
    }
    expect(
      await sql`SELECT revision, assigned_user_id FROM calls_media.voicemail_mailboxes WHERE id = ${ext.id}`,
    ).toMatchObject(assigned);
    expect(
      await sql`SELECT column_name FROM information_schema.columns WHERE table_schema = 'calls_media' AND column_name LIKE '%ha1%'`,
    ).toHaveLength(0);
  });
  test("voicemail mailbox permissions, greetings, deposits, and phone/web state stay consistent", async () => {
    const a = await signupWithPlan("vm-a@example.test"),
      b = await signupWithPlan("vm-b@example.test");
    const members = [];
    for (const email of ["vm-owner@example.test", "vm-other@example.test"]) {
      await request("identity", "/api/v1/users", {
        token: a.token,
        data: { name: "Member", email, password: "member-password" },
      });
      members.push(
        await json<PublicApiOutputs["auth"]["login"]>(
          request("identity", "/api/v1/auth/login", {
            data: { email, password: "member-password" },
          }),
        ),
      );
    }
    const owner = members[0]!,
      stranger = members[1]!;
    const extension = await json<{ id: string }>(
      request("pbx", "/api/v1/extensions", {
        token: a.token,
        data: { number: "101", displayName: "Mailbox", assignedUserId: owner.actor.userId },
      }),
    );
    const mailbox = extension.id;
    await eventually(async () =>
      expect(
        await json(request("calls-media", "/api/v1/mailboxes", { token: owner.token })),
      ).toMatchObject([{ id: mailbox, extensionNumber: "101", newCount: 0, savedCount: 0 }]),
    );
    expect(
      await json(request("calls-media", "/api/v1/mailboxes", { token: stranger.token })),
    ).toEqual([]);
    expect(
      await status(
        request("calls-media", `/api/v1/mailboxes/${mailbox}/messages`, {
          token: stranger.token,
        }),
      ),
    ).toBe(404);
    const deposit = `/internal/voicemail-messages?businessId=${a.actor.businessId}&mailboxId=${mailbox}&producerMessageId=${randomUUID()}&caller=12015550101&receivedAt=2026-11-12T12:00:00.123456Z`;
    const first = await producerUpload(deposit);
    expect(first.status).toBe(201);
    const { id } = (await first.json()) as { id: string };
    expect(await json(producerUpload(deposit))).toEqual({ id });
    expect(await status(producerUpload(deposit.replace(".123456Z", ".123457Z")))).toBe(409);
    expect(
      await status(producerUpload(deposit.replace("caller=12015550101", "caller=other"))),
    ).toBe(409);
    expect(await status(producerUpload(deposit, wav({ dataBytes: 32000 })))).toBe(409);
    const list = async (internal = false, folder = "new") =>
      (
        await request(
          "calls-media",
          internal
            ? `/internal/mailboxes/${mailbox}/messages?businessId=${a.actor.businessId}&folder=${folder}`
            : `/api/v1/mailboxes/${mailbox}/messages?folder=${folder}`,
          { token: internal ? internalToken : owner.token },
        )
      ).json();
    expect(await list()).toMatchObject({
      items: [{ id, folder: "new", heard: false, durationMs: 1000 }],
    });
    const internalPath = `/internal/voicemail-messages/${id}?businessId=${a.actor.businessId}`;
    expect(
      await status(
        request("calls-media", internalPath, {
          token: internalToken,
          method: "PATCH",
          data: { heard: true },
        }),
      ),
    ).toBe(200);
    expect(await list()).toMatchObject({ items: [{ id, folder: "new", heard: true }] });
    expect(
      await status(
        request("calls-media", `/api/v1/voicemail-messages/${id}`, {
          token: owner.token,
          method: "PATCH",
          data: { folder: "saved" },
        }),
      ),
    ).toBe(200);
    expect(await list(true, "saved")).toMatchObject({
      items: [{ id, folder: "saved", heard: true }],
    });
    const content = await request("calls-media", `/api/v1/voicemail-messages/${id}/content`, {
      token: owner.token,
    });
    expect(content.headers.get("content-type")).toMatch(/^audio\/wav/);
    expect(Buffer.from(await content.arrayBuffer())).toEqual(wav());
    const greeting = await json<{
      id: string;
    }>(upload("/api/v1/audio-assets", a.token));
    const foreign = await json<{
      id: string;
    }>(upload("/api/v1/audio-assets", b.token));
    expect(
      await status(
        request("calls-media", `/api/v1/mailboxes/${mailbox}`, {
          token: owner.token,
          method: "PATCH",
          data: { greetingAssetId: foreign.id },
        }),
      ),
    ).toBe(400);
    expect(
      await status(
        request("calls-media", `/api/v1/mailboxes/${mailbox}`, {
          token: owner.token,
          method: "PATCH",
          data: { greetingAssetId: greeting.id },
        }),
      ),
    ).toBe(200);
    const phoneGreeting = await request(
      "calls-media",
      `/internal/mailboxes/${mailbox}/greeting?businessId=${a.actor.businessId}`,
      { token: internalToken },
    );
    expect(phoneGreeting.headers.get("content-type")).toMatch(/^audio\/wav/);
    expect(Buffer.from(await phoneGreeting.arrayBuffer())).toEqual(wav());
    expect(
      await status(
        request("calls-media", `/api/v1/audio-assets/${greeting.id}`, {
          token: a.token,
          method: "DELETE",
        }),
      ),
    ).toBe(409);
    for (const [path, method, data] of [
      [`/api/v1/mailboxes/${mailbox}/messages`, "GET", undefined],
      [`/api/v1/mailboxes/${mailbox}`, "PATCH", { greetingAssetId: null }],
      [`/api/v1/voicemail-messages/${id}/content`, "GET", undefined],
      [`/api/v1/voicemail-messages/${id}`, "PATCH", { heard: true }],
      [`/api/v1/voicemail-messages/${id}`, "DELETE", undefined],
    ] as const)
      expect(await status(request("calls-media", path, { token: b.token, method, data }))).toBe(
        404,
      );
    expect(
      await status(
        request(
          "calls-media",
          `/internal/mailboxes/${mailbox}/messages?businessId=${b.actor.businessId}`,
          { token: internalToken },
        ),
      ),
    ).toBe(404);
    expect(
      await status(
        request("calls-media", internalPath, { token: internalToken, method: "DELETE" }),
      ),
    ).toBe(200);
    expect(
      await status(
        request("calls-media", internalPath, { token: internalToken, method: "DELETE" }),
      ),
    ).toBe(200);
    expect(await status(producerUpload(deposit))).toBe(200);
    expect(await list(true, "saved")).toMatchObject({ items: [] });
    expect(await list(false, "new")).toMatchObject({ items: [] });
    expect(
      await status(
        request("calls-media", `/api/v1/voicemail-messages/${id}`, {
          token: owner.token,
          method: "DELETE",
        }),
      ),
    ).toBe(404);
    for (const path of [
      `/api/v1/voicemail-messages/${id}/content`,
      `/internal/voicemail-messages/${id}/content?businessId=${a.actor.businessId}`,
    ])
      expect(
        await status(
          request("calls-media", path, {
            token: path.startsWith("/internal/") ? internalToken : owner.token,
          }),
        ),
      ).toBe(404);
    await restartService("calls-media");
    // The message row stays, without audio, so the producer retry above stayed deduplicated.
    expect(
      await sql`SELECT asset_id, deleted_at IS NOT NULL AS deleted FROM calls_media.voicemail_messages WHERE id = ${id}`,
    ).toEqual([{ asset_id: null, deleted: true }]);
    expect(
      await sql`SELECT count(*)::int AS live FROM calls_media.audio_assets WHERE kind = 'voicemail' AND business_id = ${a.actor.businessId} AND status = 'ready'`,
    ).toEqual([{ live: 0 }]);
    expect(
      await status(
        producerUpload(
          deposit
            .replace(mailbox, randomUUID())
            .replace(/producerMessageId=[^&]+/, `producerMessageId=${randomUUID()}`),
        ),
      ),
    ).toBe(404);
  });
  test("voicemail paging traverses tied timestamps in both directions and rejects disabled deposits", async () => {
    const a = await signupWithPlan("vm-paging@example.test");
    const { id: mailbox } = await json<{ id: string }>(
      request("pbx", "/api/v1/extensions", {
        token: a.token,
        data: { number: "101", displayName: "Paged" },
      }),
    );
    await eventually(async () =>
      expect(
        await json(request("calls-media", "/api/v1/mailboxes", { token: a.token })),
      ).toMatchObject([{ id: mailbox }]),
    );
    for (let i = 0; i < 105; i++)
      expect(
        await status(
          producerUpload(
            `/internal/voicemail-messages?businessId=${a.actor.businessId}&mailboxId=${mailbox}&producerMessageId=${randomUUID()}&caller=101&receivedAt=2026-11-12T12:00:00Z`,
          ),
        ),
      ).toBe(201);
    const lists: string[][] = [];
    for (const internal of [false, true]) {
      let cursor: string | null = null;
      const ids: string[] = [];
      do {
        const path = internal
          ? `/internal/mailboxes/${mailbox}/messages?businessId=${a.actor.businessId}`
          : `/api/v1/mailboxes/${mailbox}/messages?folder=new`;
        const page: { items: { id: string }[]; nextCursor: string | null } = await json(
          request("calls-media", `${path}&limit=37${cursor ? `&cursor=${cursor}` : ""}`, {
            token: internal ? internalToken : a.token,
          }),
        );
        ids.push(...page.items.map((r) => r.id));
        cursor = page.nextCursor;
      } while (cursor);
      expect(ids).toHaveLength(105);
      expect(new Set(ids).size).toBe(105);
      lists.push(ids);
    }
    expect(lists[0]).toEqual(lists[1]!.toReversed());
    await request("pbx", `/api/v1/extensions/${mailbox}`, {
      token: a.token,
      method: "PATCH",
      data: { enabled: false },
    });
    await eventually(async () =>
      expect(
        await sql`SELECT enabled FROM calls_media.voicemail_mailboxes WHERE id = ${mailbox}`,
      ).toMatchObject([{ enabled: false }]),
    );
    expect(
      await status(
        producerUpload(
          `/internal/voicemail-messages?businessId=${a.actor.businessId}&mailboxId=${mailbox}&producerMessageId=${randomUUID()}&caller=101&receivedAt=2026-11-12T12:00:00Z`,
        ),
      ),
    ).toBe(409);
    expect(
      await status(
        request("calls-media", `/api/v1/mailboxes/${mailbox}/messages`, { token: a.token }),
      ),
    ).toBe(200);
  }, 90000);
  test("recordings can arrive before legs, deduplicate across processes, and retain deletion tombstones", async () => {
    const a = await signup("recording-a@example.test"),
      b = await signup("recording-b@example.test");
    const sessionId = randomUUID(),
      producer = randomUUID();
    const path = `/internal/recordings?businessId=${a.actor.businessId}&sessionId=${sessionId}&producerRecordingId=${producer}&startedAt=2026-11-12T12:00:00Z`;
    const port = await freePort(),
      endpoint = `http://127.0.0.1:${port}`;
    const command = required(commands, "calls-media");
    const replica = spawn(process.execPath, [command.entry], {
      env: { ...command.env, PORT: String(port) },
      stdio: ["ignore", "pipe", "pipe"],
    });
    processes.push(replica);
    replica.stderr?.on("data", (chunk) => logs.push(`calls-media-replica: ${chunk}`));
    try {
      await eventually(async () => expect(await status(fetch(`${endpoint}/readyz`))).toBe(200));
      const race = await Promise.all([
        producerUpload(path),
        producerUpload(path),
        producerUpload(path, wav(), endpoint),
      ]);
      expect(race.map((r) => r.status).sort()).toEqual([200, 201, 503]);
      const responses = await Promise.all(
        race.map(async (r) => (r.status === 503 ? producerUpload(path) : r)),
      );
      expect(responses.map((r) => r.status).sort()).toEqual([200, 200, 201]);
      const ids = await Promise.all(
        responses.map(async (r) => ((await r.json()) as { id: string }).id),
      );
      expect(ids[0]).toBe(ids[1]);
      expect(ids[0]).toBe(ids[2]);
      const id = ids[0]!;
      expect(await status(producerUpload(path))).toBe(200);
      expect(
        await status(producerUpload(path.replace(a.actor.businessId, b.actor.businessId))),
      ).toBe(409);
      expect(await status(producerUpload(path, wav({ dataBytes: 32000 })))).toBe(409);
      expect(await status(producerUpload(path.replace("12:00:00", "12:00:01")))).toBe(409);
      const precise = path.replace(producer, randomUUID()).replace("12:00:00Z", "12:00:00.123456Z");
      expect(await status(producerUpload(precise))).toBe(201);
      expect(await status(producerUpload(precise.replace(".123456Z", ".123457Z")))).toBe(409);
      const preciseRow = await json<{ id: string }>(producerUpload(precise));
      expect(
        await status(
          request("calls-media", `/api/v1/recordings/${preciseRow.id}`, {
            token: a.token,
            method: "DELETE",
          }),
        ),
      ).toBe(200);
      expect(
        await json(request("calls-media", "/api/v1/recordings", { token: a.token })),
      ).toMatchObject({ items: [{ id, sessionId, byteSize: 16044 }] });
      const content = await request("calls-media", `/api/v1/recordings/${id}/content`, {
        token: a.token,
      });
      expect(content.headers.get("content-type")).toMatch(/^audio\/wav/);
      expect(Buffer.from(await content.arrayBuffer())).toEqual(wav());
      for (const method of ["GET", "DELETE"])
        expect(
          await status(
            request(
              "calls-media",
              `/api/v1/recordings/${id}${method === "GET" ? "/content" : ""}`,
              { token: b.token, method },
            ),
          ),
        ).toBe(404);
      await postCall(a.actor.businessId, sessionId);
      await eventually(async () =>
        expect(
          await json(request("calls-media", `/api/v1/calls/${sessionId}`, { token: a.token })),
        ).toMatchObject({ recordings: [{ id }], legs: [{}] }),
      );
      expect(
        await status(
          request("calls-media", `/api/v1/recordings/${id}`, {
            token: a.token,
            method: "DELETE",
          }),
        ),
      ).toBe(200);
      expect(await status(producerUpload(path))).toBe(200);
      expect(
        await json(request("calls-media", `/api/v1/calls/${sessionId}`, { token: a.token })),
      ).toMatchObject({ recordings: [] });
      expect(
        await sql`SELECT id FROM calls_media.call_recordings WHERE producer_recording_id = ${producer} AND deleted_at IS NULL`,
      ).toHaveLength(0);
      expect(
        await sql`SELECT id FROM calls_media.audio_assets WHERE business_id = ${a.actor.businessId} AND status = 'ready'`,
      ).toHaveLength(0);
    } finally {
      const exit = once(replica, "exit");
      replica.kill("SIGTERM");
      await exit;
    }
  });
  test("recordings validate producer metadata, enforce admin access, and accept exactly the upload cap", async () => {
    const a = await signup("recording-limits@example.test");
    await request("identity", "/api/v1/users", {
      token: a.token,
      data: { name: "Member", email: "recording-member@example.test", password: "member-password" },
    });
    const member = await json<{ token: string }>(
      request("identity", "/api/v1/auth/login", {
        data: { email: "recording-member@example.test", password: "member-password" },
      }),
    );
    expect(
      await status(request("calls-media", "/api/v1/recordings", { token: member.token })),
    ).toBe(403);
    const session = randomUUID();
    const path = `/internal/recordings?businessId=${a.actor.businessId}&sessionId=${session}&producerRecordingId=${randomUUID()}&startedAt=2026-11-12T12:00:00Z`;
    expect(
      await status(
        fetch(`${required(urls, "calls-media")}${path}`, {
          method: "POST",
          headers: { "content-type": "audio/wav" },
          body: wav(),
        }),
      ),
    ).toBe(401);
    expect(await status(producerUpload(path.replace(session, "invalid")))).toBe(400);
    expect(await status(producerUpload(path, wav({ channels: 2 })))).toBe(400);
    expect(await status(producerUpload(path, Buffer.alloc(400 * 1024 * 1024 + 1)))).toBe(413);
    // A six-hour call.
    expect(await status(producerUpload(path, wav({ dataBytes: 6 * 3600 * 16000 })))).toBe(201);
    await postCall(a.actor.businessId, session);
    await eventually(async () =>
      expect(
        await json(request("calls-media", `/api/v1/calls/${session}`, { token: member.token })),
      ).toMatchObject({ recordings: [] }),
    );
    const rss = await readFile(`/proc/${required(running, "calls-media").pid}/status`, "utf8");
    process.stderr.write(`calls-media peak RSS: ${rss.match(/^VmHWM:.*$/m)?.[0]}\n`);
  });
  test("failed asset uploads stay hidden and cleanup retries without racing locked intents", async () => {
    vi.stubEnv("DATABASE_URL", required(databases, "calls-media"));
    const { sql: client, db } = await database("calls_media", "unused");
    vi.unstubAllEnvs();
    const objects = new Map<string, Uint8Array>();
    const store = {
      put: async (key: string, body: ReadableStream<Uint8Array>) => {
        objects.set(key, new Uint8Array(await new Response(body).arrayBuffer()));
      },
      get: async () => null,
      remove: async (key: string) => {
        objects.delete(key);
      },
    };
    const deps = { sql: client, db, store };
    const businessId = randomUUID();
    // A body streams once, so each attempt gets its own.
    const input = () => ({
      businessId,
      kind: "greeting" as const,
      name: null,
      body: new Blob([wav()]).stream(),
      createdByUserId: null,
    });
    try {
      const paused = new Proxy(db, {
        get(target, property, receiver) {
          if (property === "transaction")
            return async (fn: Parameters<typeof db.transaction>[0]) => {
              await client`DELETE FROM calls_media.audio_assets WHERE business_id = ${businessId}`;
              return db.transaction(fn);
            };
          return Reflect.get(target, property, receiver);
        },
      });
      await expect(storeAsset({ ...deps, db: paused }, input())).rejects.toMatchObject({
        status: 503,
      });
      expect(objects.size).toBe(0);
      await expect(
        storeAsset(
          {
            ...deps,
            store: {
              ...store,
              put: async () => {
                throw new Error("storage down");
              },
            },
          },
          input(),
        ),
      ).rejects.toThrow();
      await expect(
        storeAsset(deps, input(), async () => {
          throw new Error("finalization failed");
        }),
      ).rejects.toThrow();
      expect(
        await client`SELECT id FROM calls_media.audio_assets WHERE business_id = ${businessId} AND status = 'ready'`,
      ).toHaveLength(0);
      expect(objects.size).toBe(1);
      await client`UPDATE calls_media.audio_assets SET updated_at = now() - interval '16 minutes' WHERE business_id = ${businessId}`;
      const pending =
        await client`SELECT id FROM calls_media.audio_assets WHERE business_id = ${businessId}`;
      let unlock!: () => void, locked!: () => void;
      const held = new Promise<void>((r) => {
          unlock = r;
        }),
        entered = new Promise<void>((r) => {
          locked = r;
        });
      const lock = client.begin(async (tx) => {
        await tx`SELECT id FROM calls_media.audio_assets WHERE id = ${pending[0]!.id} FOR UPDATE`;
        locked();
        await held;
      });
      await entered;
      await sweepAssets({
        ...deps,
        store: {
          ...store,
          remove: async () => {
            throw new Error("remove failed");
          },
        },
      });
      expect(
        await client`SELECT id FROM calls_media.audio_assets WHERE business_id = ${businessId}`,
      ).toHaveLength(2);
      await client`UPDATE calls_media.audio_assets SET updated_at = now() - interval '16 minutes'
        WHERE business_id = ${businessId} AND id <> ${pending[0]!.id}`;
      await sweepAssets(deps);
      expect(
        await client`SELECT id FROM calls_media.audio_assets WHERE id = ${pending[0]!.id}`,
      ).toHaveLength(1);
      unlock();
      await lock;
      await sweepAssets(deps);
      expect(
        await client`SELECT id FROM calls_media.audio_assets WHERE business_id = ${businessId}`,
      ).toHaveLength(0);
      expect(objects.size).toBe(0);
      const errors = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        for (const status of ["deleted", "pending"]) {
          await client`INSERT INTO calls_media.audio_assets (business_id, kind, object_key, byte_size, duration_ms, sha256, status, updated_at)
            SELECT ${businessId}, 'greeting', ${businessId} || '/blocked-' || n, 0, 0, '', ${status}, now() - interval '1 day'
            FROM generate_series(1, 20) AS n`;
          const key = `${businessId}/removable.wav`;
          await client`INSERT INTO calls_media.audio_assets (business_id, kind, object_key, byte_size, duration_ms, sha256, status)
            VALUES (${businessId}, 'greeting', ${key}, 0, 0, '', 'deleted')`;
          objects.set(key, wav());
          for (let attempt = 0; attempt < 2; attempt++)
            await sweepAssets({
              ...deps,
              store: {
                ...store,
                remove: async (candidate) => {
                  if (candidate !== key) throw new Error("remove failed");
                  objects.delete(candidate);
                },
              },
            });
          expect(objects.has(key)).toBe(false);
          expect(
            await client`SELECT id FROM calls_media.audio_assets WHERE object_key = ${key}`,
          ).toHaveLength(0);
          expect(
            await client`SELECT id FROM calls_media.audio_assets WHERE business_id = ${businessId} AND updated_at > now() - interval '1 minute'`,
          ).toHaveLength(20);
          await client`DELETE FROM calls_media.audio_assets WHERE business_id = ${businessId}`;
        }
      } finally {
        errors.mockRestore();
      }
    } finally {
      await client`DELETE FROM calls_media.audio_assets WHERE business_id = ${businessId}`;
      await client.end();
    }
  });
  test("call history and readiness survive an audio storage outage", async () => {
    const a = await signup("storage-outage@example.test");
    const sessionId = randomUUID();
    await postCall(a.actor.businessId, sessionId);
    await eventually(async () =>
      expect(
        await status(request("calls-media", `/api/v1/calls/${sessionId}`, { token: a.token })),
      ).toBe(200),
    );
    const response = await upload("/api/v1/audio-assets", a.token);
    expect(response.status).toBe(201);
    const { id } = (await response.json()) as { id: string };
    for (const [key, value] of Object.entries({
      ...storageEnv,
      S3_ENDPOINT: `http://${garage.getHost()}:${garage.getMappedPort(3900)}`,
    }))
      vi.stubEnv(key, value);
    const store = objectStore();
    try {
      const object = await store.get(`${a.actor.businessId}/${id}.wav`);
      expect(object).not.toBeNull();
      expect(Buffer.from(await new Response(object!.body).arrayBuffer())).toEqual(wav());
    } finally {
      vi.unstubAllEnvs();
    }
    await run("docker", ["stop", "--time", "1", garage.getId()]);
    try {
      expect(await status(request("calls-media", "/api/v1/calls", { token: a.token }))).toBe(200);
      expect(
        await status(request("calls-media", `/api/v1/calls/${sessionId}`, { token: a.token })),
      ).toBe(200);
      expect(await status(request("calls-media", "/readyz"))).toBe(200);
      expect(
        await status(
          request("calls-media", `/api/v1/audio-assets/${id}/content`, { token: a.token }),
        ),
      ).toBe(503);
    } finally {
      await run("docker", ["start", garage.getId()]);
      await eventually(async () => expect(await status(fetch(`${garageAdmin}/health`))).toBe(200));
    }
  }, 60000);
  test("greeting audio round-trip is tenant scoped, persists, and soft deletes", async () => {
    const a = await signup("audio-a@example.test"),
      b = await signup("audio-b@example.test");
    const response = await upload("/api/v1/audio-assets?name=Greeting", a.token);
    expect(response.status).toBe(201);
    const { id } = (await response.json()) as { id: string };
    for (const [key, value] of Object.entries({
      ...storageEnv,
      S3_ENDPOINT: `http://${garage.getHost()}:${garage.getMappedPort(3900)}`,
    }))
      vi.stubEnv(key, value);
    const store = objectStore();
    try {
      const object = await store.get(`${a.actor.businessId}/${id}.wav`);
      expect(Buffer.from(await new Response(object!.body).arrayBuffer())).toEqual(wav());
    } finally {
      vi.unstubAllEnvs();
    }
    expect(
      await json(request("calls-media", `/api/v1/audio-assets/${id}`, { token: a.token })),
    ).toMatchObject({ id, name: "Greeting", durationMs: 1000, byteSize: 16044 });
    for (const token of [a.token]) {
      const content = await request("calls-media", `/api/v1/audio-assets/${id}/content`, { token });
      expect(content.status).toBe(200);
      expect(content.headers.get("content-type")).toMatch(/^audio\/wav/);
      expect(Buffer.from(await content.arrayBuffer())).toEqual(wav());
    }
    expect(
      await json(request("calls-media", "/api/v1/audio-assets", { token: a.token })),
    ).toMatchObject({ items: [{ id }] });
    expect(
      await json(request("calls-media", "/api/v1/audio-assets", { token: b.token })),
    ).toMatchObject({ items: [] });
    for (const suffix of ["", "/content"])
      expect(
        await status(
          request("calls-media", `/api/v1/audio-assets/${id}${suffix}`, { token: b.token }),
        ),
      ).toBe(404);
    expect(
      await status(
        request("calls-media", `/api/v1/audio-assets/${id}`, {
          token: b.token,
          method: "DELETE",
        }),
      ),
    ).toBe(404);
    await restartService("calls-media");
    expect(
      Buffer.from(
        await (
          await request("calls-media", `/api/v1/audio-assets/${id}/content`, { token: a.token })
        ).arrayBuffer(),
      ),
    ).toEqual(wav());
    expect(
      await status(
        request("calls-media", `/api/v1/audio-assets/${id}`, {
          token: a.token,
          method: "DELETE",
        }),
      ),
    ).toBe(200);
    expect(
      await status(request("calls-media", `/api/v1/audio-assets/${id}`, { token: a.token })),
    ).toBe(404);
    await restartService("calls-media");
    await eventually(async () =>
      expect(await sql`SELECT id FROM calls_media.audio_assets WHERE id = ${id}`).toHaveLength(0),
    );
    expect(await store.get(`${a.actor.businessId}/${id}.wav`)).toBeNull();
  });
  test("greeting uploads reject malformed WAV, wrong MIME, and oversized bodies", async () => {
    const a = await signup("audio-invalid@example.test");
    for (const [bytes, type, expected] of [
      [wav({ channels: 2 }), "audio/wav", 400],
      [Buffer.from("text"), "audio/wav", 400],
      [wav(), "application/octet-stream", 415],
      [Buffer.alloc(10 * 1024 * 1024 + 1), "audio/wav", 413],
    ] as const)
      expect(await status(upload("/api/v1/audio-assets", a.token, bytes, type))).toBe(expected);
  });
  test("garage bootstrap is repeatable and grants the bucket", async () => {
    const admin = async (operation: string) =>
      (
        await fetch(`${garageAdmin}/v2/${operation}`, {
          headers: { authorization: `Bearer ${garageToken}` },
        })
      ).json();
    expect(await admin("GetBucketInfo?globalAlias=pbx-audio")).toMatchObject({
      keys: [
        {
          accessKeyId: storageEnv.S3_ACCESS_KEY_ID,
          permissions: { read: true, write: true, owner: false },
        },
      ],
    });
    expect(await admin("GetClusterLayout")).toMatchObject({
      roles: [{ zone: "test", capacity: 1000000000 }],
      stagedRoleChanges: [],
    });
    await garage.restart();
    expect(await admin("GetBucketInfo?globalAlias=pbx-audio")).toMatchObject({
      keys: [{ accessKeyId: storageEnv.S3_ACCESS_KEY_ID }],
    });
  });
  test("restricts the SIP database adapter to enabled projected credentials", async () => {
    const owner = await signupWithPlan("sip-adapter@example.test");
    const response = await request("pbx", "/api/v1/extensions", {
      token: owner.token,
      data: { number: "101", displayName: "SIP adapter test" },
    });
    expect(response.status).toBe(201);
    const extension = (await response.json()) as PublicApiOutputs["extensions"]["create"];
    const url = new URL(pg.getConnectionUri());
    url.username = "pbx_kamailio";
    url.password = "integration-only-password";
    const adapter = postgres(url.toString(), { max: 1 });
    try {
      await eventually(async () => {
        const rows =
          await adapter`SELECT * FROM telephony.kamailio_subscriber WHERE username=${extension.sipUsername}`;
        expect(rows).toHaveLength(1);
        expect(rows[0]?.ha1).toBe(
          sipHa1(extension.sipUsername, "sip.example.test", extension.sipPassword),
        );
      });
      await expect(adapter`SELECT * FROM telephony.sip_directory`).rejects.toMatchObject({
        code: "42501",
      });
      await expect(adapter`DELETE FROM telephony.kamailio_subscriber`).rejects.toMatchObject({
        code: "42501",
      });
      expect(
        await status(
          request("pbx", `/api/v1/extensions/${extension.id}`, {
            method: "PATCH",
            token: owner.token,
            data: { enabled: false },
          }),
        ),
      ).toBe(200);
      await eventually(async () => {
        expect(
          await adapter`SELECT * FROM telephony.kamailio_subscriber WHERE username=${extension.sipUsername}`,
        ).toHaveLength(0);
      });
    } finally {
      await adapter.end();
    }
  });

  test("support is shared across business users, payment-independent, and tenant-scoped", async () => {
    const admin = await signup("support-admin@example.test");
    const other = await signup("support-other@example.test", false);
    const members = [];
    for (const name of ["Alice", "Bob"]) {
      expect(
        await status(
          request("identity", "/api/v1/users", {
            token: admin.token,
            data: { name, email: `support-${name}@example.test`, password: "member-test-password" },
          }),
        ),
      ).toBe(201);
      const login = await request("identity", "/api/v1/auth/login", {
        data: { email: `support-${name}@example.test`, password: "member-test-password" },
      });
      members.push((await login.json()) as PublicApiOutputs["auth"]["login"]);
    }
    const alice = members[0]!;
    const bob = members[1]!;
    await sql`UPDATE billing.accounts SET status = 'pending', paid_through = NULL WHERE business_id = ${admin.actor.businessId}`;
    const path = "/api/v1/support/tickets";
    expect(await status(request("identity", path))).toBe(401);
    for (const data of [
      { subject: " ", description: "Problem" },
      { subject: "Problem", description: "\n\t" },
      { subject: "x".repeat(201), description: "Problem" },
      { subject: "Problem", description: "x".repeat(4001) },
      { subject: "Problem", description: "Details", businessId: other.actor.businessId },
    ])
      expect(await status(request("identity", path, { token: alice.token, data }))).toBe(400);
    const response = await request("identity", path, {
      token: alice.token,
      data: { subject: " Audio fails ", description: " Neither party hears audio. " },
    });
    expect(response.status).toBe(201);
    const ticket = (await response.json()) as {
      id: string;
      status: string;
      closedAt: string | null;
      closedByUserId: string | null;
    };
    expect(ticket).toMatchObject({
      subject: "Audio fails",
      description: "Neither party hears audio.",
      status: "open",
      closedAt: null,
    });
    for (const token of [admin.token, alice.token, bob.token]) {
      const listing = await json<PublicApiOutputs["support"]["tickets"]["list"]>(
        request("identity", path, { token }),
      );
      expect(listing.items.map((item: { id: string }) => item.id)).toEqual([ticket.id]);
      expect(await status(request("identity", `${path}/${ticket.id}`, { token }))).toBe(200);
    }
    for (const suffix of [`/${ticket.id}`, `/${randomUUID()}`]) {
      expect(await status(request("identity", `${path}${suffix}`, { token: other.token }))).toBe(
        404,
      );
      expect(
        await status(
          request("identity", `${path}${suffix}/close`, { token: other.token, data: {} }),
        ),
      ).toBe(404);
    }
    expect(
      (
        await json<PublicApiOutputs["support"]["tickets"]["list"]>(
          request("identity", path, { token: other.token }),
        )
      ).items,
    ).toEqual([]);
    const closes = await Promise.all(
      [bob.token, admin.token].map((token) =>
        request("identity", `${path}/${ticket.id}/close`, { token, data: {} }).then((r) =>
          r.json(),
        ),
      ),
    );
    expect(closes[0]).toEqual(closes[1]);
    expect(closes[0]).toMatchObject({
      status: "closed",
      closedAt: expect.any(String),
      closedByUserId: expect.any(String),
    });
    const again = await json(
      request("identity", `${path}/${ticket.id}/close`, { token: alice.token, data: {} }),
    );
    expect(again).toEqual(closes[0]);
    expect(
      (
        await json<PublicApiOutputs["support"]["tickets"]["list"]>(
          request("identity", `${path}?status=open`, { token: bob.token }),
        )
      ).items,
    ).toEqual([]);
    for (const subject of ["Second", "Third"]) {
      expect(
        await status(
          request("identity", path, {
            token: bob.token,
            data: { subject, description: "Details" },
          }),
        ),
      ).toBe(201);
    }
    await sql`UPDATE identity.support_tickets SET created_at = '2026-01-01T00:00:00Z' WHERE business_id = ${admin.actor.businessId}`;
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const page: PublicApiOutputs["support"]["tickets"]["list"] = await json(
        request("identity", `${path}?limit=1${cursor ? `&cursor=${cursor}` : ""}`, {
          token: alice.token,
        }),
      );
      expect(page.items).toHaveLength(1);
      seen.push(page.items[0]!.id);
      cursor = page.nextCursor;
    } while (cursor);
    expect(new Set(seen).size).toBe(3);
    expect(await status(request("identity", `${path}?cursor=broken`, { token: alice.token }))).toBe(
      400,
    );
    expect(
      await status(
        request("identity", `${path}?businessId=${other.actor.businessId}`, {
          token: alice.token,
        }),
      ),
    ).toBe(400);
  });

  test("concurrent customer logins queue instead of being rejected", async () => {
    await signup("login-storm@example.test");
    const attempts = await Promise.all(
      Array.from({ length: 20 }, () =>
        status(
          request("identity", "/api/v1/auth/login", {
            data: { email: "login-storm@example.test", password: "a-secure-test-password" },
          }),
        ),
      ),
    );
    expect(attempts).not.toContain(429);
    expect(attempts.every((code) => code === 200)).toBe(true);
  });

  test("a login flood sheds with 429 and a Retry-After hint", async () => {
    await signup("login-flood@example.test");
    const responses = await Promise.all(
      Array.from({ length: 150 }, () =>
        request("identity", "/api/v1/auth/login", {
          data: { email: "login-flood@example.test", password: "a-secure-test-password" },
        }),
      ),
    );
    const shed = responses.find((response) => response.status === 429);
    expect(shed, "expected some logins to shed under the flood").toBeDefined();
    expect(shed!.headers.get("retry-after")).toBe("5");
  });

  test("operator sessions expose all businesses without granting customer privileges", async () => {
    const path = "/api/v1/operator";
    const customer = await signup("operator-customer@example.test", false);
    const other = await signup("operator-other@example.test", false);
    const closed = await json<PublicApiOutputs["support"]["tickets"]["create"]>(
      request("identity", "/api/v1/support/tickets", {
        token: customer.token,
        data: { subject: "Operator closed issue", description: "Resolved issue" },
      }),
    );
    expect(
      await status(
        request("identity", `/api/v1/support/tickets/${closed.id}/close`, {
          token: customer.token,
          method: "POST",
        }),
      ),
    ).toBe(200);
    expect(
      await status(request("identity", `${path}/support/tickets`, { token: customer.token })),
    ).toBe(401);
    let response: Response;
    await eventually(async () => {
      response = await request("identity", `${path}/auth/login`, {
        data: { username: "operator", password: operatorPassword },
      });
      expect(response.status).toBe(200);
    });
    const login = (await response!.json()) as { token: string };
    const cookie = response!.headers.get("set-cookie")?.split(";")[0] ?? "";
    expect(cookie).toMatch(/^pbx_operator_session=/);
    expect(response!.headers.get("set-cookie")).toContain("HttpOnly");
    expect(
      await status(
        request("identity", `${path}/auth/login`, {
          data: { username: "operator", password: "wrong" },
        }),
      ),
    ).toBe(429);
    expect(await status(request("identity", "/api/v1/auth/me", { token: login.token }))).toBe(401);
    expect(
      await status(request("identity", "/api/v1/support/tickets", { token: login.token })),
    ).toBe(401);
    const listing = await json<PublicApiOutputs["operator"]["support"]["tickets"]["list"]>(
      request("identity", `${path}/support/tickets?status=closed`, { headers: { cookie } }),
    );
    expect(listing.items.some((item) => item.id === closed.id)).toBe(true);
    expect(listing.items[0]).toHaveProperty("businessName");
    const created = await json<PublicApiOutputs["support"]["tickets"]["create"]>(
      request("identity", "/api/v1/support/tickets", {
        token: other.token,
        data: { subject: "Another business", description: "Operator can read this too" },
      }),
    );
    expect(
      await status(
        request("identity", `${path}/support/tickets/${created.id}`, { token: login.token }),
      ),
    ).toBe(200);
    await sql`UPDATE identity.operator_sessions SET expires_at = now() - interval '1 second' WHERE token_hash = ${tokenHash(login.token)}`;
    expect(await status(request("identity", `${path}/auth/me`, { token: login.token }))).toBe(401);
    expect(
      await status(request("identity", `${path}/auth/logout`, { token: login.token, data: {} })),
    ).toBe(200);
    expect(
      await status(request("identity", `${path}/auth/logout`, { token: login.token, data: {} })),
    ).toBe(200);
    await eventually(async () => {
      response = await request("identity", `${path}/auth/login`, {
        data: { username: "operator", password: operatorPassword },
      });
      expect(response.status).toBe(200);
    });
    const second = (await response!.json()) as { token: string };
    expect(
      await status(request("identity", `${path}/auth/logout`, { token: second.token, data: {} })),
    ).toBe(200);
    expect(await status(request("identity", `${path}/auth/me`, { token: second.token }))).toBe(401);
    await eventually(async () => {
      expect(
        await status(
          request("identity", `${path}/auth/login`, {
            data: { username: "operator", password: "wrong" },
          }),
        ),
      ).toBe(401);
    });
  });

  test("operators can find any business and open a read-only view of it", async () => {
    const customer = await signup("operator-view@example.test");
    await signup("operator-view-unpaid@example.test", false);
    await json(
      request("identity", "/api/v1/support/tickets", {
        token: customer.token,
        data: { subject: "Viewed issue", description: "Operator should see this" },
      }),
    );
    expect(
      await status(request("identity", "/api/v1/operator/businesses", { token: customer.token })),
    ).toBe(401);
    let response: Response;
    await eventually(async () => {
      response = await request("identity", "/api/v1/operator/auth/login", {
        data: { username: "operator", password: operatorPassword },
      });
      expect(response.status).toBe(200);
    });
    const operator = ((await response!.json()) as { token: string }).token;
    const found = await json<PublicApiOutputs["operator"]["businesses"]["list"]>(
      request("identity", "/api/v1/operator/businesses?q=OPERATOR-VIEW", { token: operator }),
    );
    expect(found.total).toBe(2);
    expect(found.items.map((item) => [item.adminEmail, item.billingStatus])).toEqual([
      ["operator-view-unpaid@example.test", "pending"],
      ["operator-view@example.test", "active"],
    ]);
    expect(found.items[1]).toMatchObject({
      id: customer.actor.businessId,
      users: 1,
      openTickets: 1,
    });

    const viewResponse = await request(
      "identity",
      `/api/v1/operator/businesses/${customer.actor.businessId}/view`,
      { token: operator, method: "POST", headers: { "content-type": "application/json" } },
    );
    expect(viewResponse.status).toBe(200);
    expect(viewResponse.headers.get("set-cookie")).toMatch(/^pbx_session=view\./);
    const view = ((await viewResponse.json()) as { token: string }).token;
    expect(
      await json<PublicApiOutputs["auth"]["me"]>(
        request("identity", "/api/v1/auth/me", { token: view }),
      ),
    ).toMatchObject({ businessId: customer.actor.businessId, role: "admin", readOnly: true });
    expect(await status(request("identity", "/api/v1/support/tickets", { token: view }))).toBe(200);
    expect(await status(request("pbx", "/api/v1/extensions", { token: view }))).toBe(200);
    expect(
      await status(
        request("identity", "/api/v1/support/tickets", {
          token: view,
          data: { subject: "Blocked", description: "Read-only views cannot write" },
        }),
      ),
    ).toBe(403);
    expect(await status(request("pbx", "/api/v1/me/softphone", { token: view }))).toBe(403);
    expect(
      await status(request("identity", "/api/v1/auth/logout", { token: view, data: {} })),
    ).toBe(200);
    expect(await status(request("identity", "/api/v1/auth/me", { token: view }))).toBe(401);
  });

  test("only operator sessions can read and change live prices, outside the published API", async () => {
    const path = `${origin}/api/v1/operator/billing/prices`;
    const customer = await signup("operator-prices@example.test", false);
    const call = (token: string | null, data?: unknown) =>
      fetch(path, {
        method: data ? "PUT" : "GET",
        headers: {
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...(data ? { "content-type": "application/json" } : {}),
        },
        ...(data ? { body: JSON.stringify(data) } : {}),
      });
    expect(await status(call(null))).toBe(401);
    expect(await status(call(customer.token))).toBe(401);
    expect(await status(call("x".repeat(101)))).toBe(401);
    let login: Response;
    await eventually(async () => {
      login = await request("identity", "/api/v1/operator/auth/login", {
        data: { username: "operator", password: operatorPassword },
      });
      expect(login.status).toBe(200);
    });
    const { token } = (await login!.json()) as { token: string };
    const live = await json<PublicApiOutputs["operatorBilling"]["prices"]["get"]>(call(token));
    const original = live.prices;
    const cheaper = { ...original, extension: "1.49" };
    const save = (prices: unknown, expectedVersion = live.version, as = token) =>
      call(as, { expectedVersion, prices });
    expect(await status(save(cheaper, live.version, customer.token))).toBe(401);
    expect(await status(save(cheaper, live.version + 1))).toBe(409);
    expect(await status(save({ ...original, extension: "11.51" }))).toBe(400);
    expect(await status(save({ ...cheaper, extra: "1" }))).toBe(400);
    const saved = await save(cheaper);
    expect(saved.status).toBe(200);
    const next = (await saved.json()) as PublicApiOutputs["operatorBilling"]["prices"]["update"];
    expect(next.version).toBe(live.version + 1);
    try {
      const catalog = await json<PublicApiOutputs["catalog"]>(
        request("billing", "/api/v1/billing/catalog"),
      );
      expect(catalog.extension).toBe("1.49");
    } finally {
      expect(await status(save(original, next.version))).toBe(200);
    }
    const forecastPath = `${origin}/api/v1/operator/billing/forecast?days=14`;
    const forecast = (as: string | null) =>
      fetch(forecastPath, { headers: as ? { authorization: `Bearer ${as}` } : {} });
    expect(await status(forecast(null))).toBe(401);
    expect(await status(forecast(customer.token))).toBe(401);
    const projected = await json<PublicApiOutputs["operatorBilling"]["forecast"]>(forecast(token));
    expect(projected.days).toHaveLength(14);
    expect(projected.timezone).toBe("America/New_York");
    const regular = await json<PublicApiOutputs["operatorBilling"]["prices"]["get"]>(call(token));
    const toggle = await call(token, {
      expectedVersion: regular.version,
      prices: original,
      flashSaleEnabled: true,
    });
    expect(toggle.status).toBe(200);
    const scheduled = (await toggle.json()) as PublicApiOutputs["operatorBilling"]["prices"]["get"];
    try {
      expect(scheduled.flashSale).toMatchObject({ enabled: true, timezone: "America/New_York" });
      const advertised = await json<PublicApiOutputs["catalog"]>(
        request("billing", "/api/v1/billing/catalog"),
      );
      expect(advertised.flashSale).toMatchObject({
        enabled: true,
        active: scheduled.flashSale.active,
        regularPrices: original,
      });
      expect(advertised.plan.price).toBe(scheduled.flashSale.active ? "0" : original.plan.price);
    } finally {
      expect(
        await status(
          call(token, {
            expectedVersion: scheduled.version,
            prices: original,
            flashSaleEnabled: false,
            flashSaleWindows: regular.flashSale.windows,
          }),
        ),
      ).toBe(200);
    }
    expect(
      await status(request("identity", "/api/v1/operator/auth/logout", { token, data: {} })),
    ).toBe(200);
    expect(await status(call(token))).toBe(401);
    const spec = await json<{ paths: Record<string, unknown> }>(request("web", "/openapi.json"));
    expect(Object.keys(spec.paths).filter((key) => key.startsWith("/operator/billing"))).toEqual(
      [],
    );
    expect(spec.paths["/operator/support/tickets"]).toBeDefined();
  });

  test("operators save sale windows and see upcoming billing income in the browser", async () => {
    await withPage(async (page) => {
      await eventually(async () => {
        const response = await page.context().request.post(`${origin}/api/v1/operator/auth/login`, {
          data: { username: "operator", password: operatorPassword },
        });
        expect(response.status()).toBe(200);
      });
      const settingsUrl = `${origin}/api/v1/operator/billing/prices`;
      const original = await (await page.context().request.get(settingsUrl)).json();
      try {
        await page.goto(`${origin}/operator/pricing`);
        await page.getByText("Expected billing income", { exact: true }).waitFor();
        await page
          .getByRole("columnheader", { name: "Expected card charges", exact: true })
          .waitFor();
        await page.getByLabel("Sale start 1", { exact: true }).fill("00:00");
        await page.getByLabel("Sale end 1", { exact: true }).fill("24:00");
        await page.getByRole("button", { name: "Remove sale window 2", exact: true }).click();
        await page.getByRole("switch", { name: "Enable scheduled flash sale" }).click();
        await page.getByRole("button", { name: "Save sale schedule", exact: true }).click();
        await expect
          .poll(
            async () =>
              (await (await page.context().request.get(`${origin}/api/v1/billing/catalog`)).json())
                .plan.price,
          )
          .toBe("0");
        await page.reload();
        expect(await page.getByLabel("Sale start 1", { exact: true }).inputValue()).toBe("00:00");
        await page.goto(`${origin}/pricing`);
        await page.getByText(/00:00-24:00/).waitFor();
        await page.getByText("$0", { exact: true }).first().waitFor();
      } finally {
        const current = await (await page.context().request.get(settingsUrl)).json();
        const restored = await page.context().request.put(settingsUrl, {
          data: {
            expectedVersion: current.version,
            prices: original.prices,
            flashSaleEnabled: original.flashSale.enabled,
            flashSaleWindows: original.flashSale.windows,
          },
        });
        expect(restored.status()).toBe(200);
      }
    });
  });
  test("operator password rotation and missing configuration preserve customer access", async () => {
    const original = required(commands, "identity");
    const customer = await signup("operator-rotation@example.test", false);
    let response: Response;
    await eventually(async () => {
      response = await request("identity", "/api/v1/operator/auth/login", {
        data: { username: "operator", password: operatorPassword },
      });
      expect(response.status).toBe(200);
    });
    const oldSession = (await response!.json()) as PublicApiOutputs["operator"]["auth"]["login"];
    const restart = async (passwordHash: string | undefined) => {
      const child = required(running, "identity");
      const stopped = once(child, "exit");
      child.kill("SIGTERM");
      await stopped;
      commands.set("identity", {
        ...original,
        env: { ...original.env, OPERATOR_PASSWORD_HASH: passwordHash },
      });
      await startService("identity");
    };
    try {
      const newPassword = "rotated-integration-operator-password";
      await restart(await hashPassword(newPassword));
      expect(
        await status(request("identity", "/api/v1/operator/auth/me", { token: oldSession.token })),
      ).toBe(401);
      expect(
        await status(
          request("identity", "/api/v1/operator/auth/login", {
            data: { username: "operator", password: operatorPassword },
          }),
        ),
      ).toBe(401);
      await eventually(async () => {
        expect(
          await status(
            request("identity", "/api/v1/operator/auth/login", {
              data: { username: "operator", password: newPassword },
            }),
          ),
        ).toBe(200);
      });
      await restart(undefined);
      expect(
        await status(
          request("identity", "/api/v1/operator/auth/login", {
            data: { username: "operator", password: newPassword },
          }),
        ),
      ).toBe(401);
      expect(
        await status(request("identity", "/api/v1/support/tickets", { token: customer.token })),
      ).toBe(200);
    } finally {
      await sql`DELETE FROM identity.operator_sessions WHERE token_hash = ${tokenHash(oldSession.token)}`;
      await restart(original.env.OPERATOR_PASSWORD_HASH);
    }
  });

  test("browser support works before payment and operator signs in through the Email field", async () => {
    await signup("browser-support@example.test", false);
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      page.setDefaultTimeout(5000);
      await page.context().request.post(`${origin}/api/v1/auth/login`, {
        data: { email: "browser-support@example.test", password: "a-secure-test-password" },
      });
      await page.goto(`${origin}/billing`);
      await page.getByRole("link", { name: "Support", exact: true }).click();
      await page.getByRole("heading", { name: "Support", exact: true }).waitFor();
      await page.getByLabel("Subject", { exact: true }).fill("Browser support issue");
      await page.getByLabel("Description", { exact: true }).fill("Audio breaks in the browser.");
      await page.getByRole("button", { name: "Open ticket", exact: true }).click();
      const row = page.getByRole("row").filter({ hasText: "Browser support issue" });
      await row.waitFor();
      await row.getByRole("button", { name: "Expand row" }).click();
      await page.getByText("Audio breaks in the browser.", { exact: true }).waitFor();
      await page.getByRole("button", { name: "Close ticket", exact: true }).click();
      await row.getByText("Closed", { exact: true }).waitFor();
      await page.reload();
      await page.getByRole("row").filter({ hasText: "Browser support issue" }).waitFor();
      await page.route("**/api/v1/billing/account", (route) =>
        route.fulfill({ status: 503, json: { message: "Billing unavailable" } }),
      );
      await page.reload();
      await page.getByRole("heading", { name: "Support", exact: true }).waitFor();
      await page.getByRole("row").filter({ hasText: "Browser support issue" }).waitFor();
      await page.getByRole("button", { name: "Log out", exact: true }).click();
      await page.getByLabel("Email", { exact: true }).fill("operator");
      await page.getByTestId("login-password").fill(operatorPassword);
      await page.getByTestId("login-submit").click();
      await page.getByRole("heading", { name: "Support tickets", exact: true }).waitFor();
      expect(new URL(page.url()).pathname).toBe("/operator/support");
      expect(await page.getByTestId("softphone-call").count()).toBe(0);
      await page.getByRole("combobox", { name: "Ticket status" }).click();
      await page.getByRole("option", { name: "Closed", exact: true }).click();
      await page.getByRole("row").filter({ hasText: "Browser support issue" }).waitFor();
      await page.getByRole("button", { name: "Log out", exact: true }).click();
      await page.goto(`${origin}/operator/support`);
      await expect.poll(() => new URL(page.url()).pathname).toBe("/login");
    } finally {
      await browser.close();
    }
  });

  test("operator keeps polling after pagination and can leave an expired session", async () => {
    const customer = await signup("operator-polling@example.test", false);
    await sql`INSERT INTO identity.support_tickets (business_id, opened_by_user_id, subject, description)
      SELECT ${customer.actor.businessId}, ${customer.actor.userId}, 'Polling fixture ' || n, 'Details'
      FROM generate_series(1, 21) AS n`;
    await withPage(async (page) => {
      let session: PublicApiOutputs["operator"]["auth"]["login"] | undefined;
      await eventually(async () => {
        const response = await page.context().request.post(`${origin}/api/v1/operator/auth/login`, {
          data: { username: "operator", password: operatorPassword },
        });
        expect(response.status()).toBe(200);
        session = (await response.json()) as PublicApiOutputs["operator"]["auth"]["login"];
      });
      await page.goto(`${origin}/operator/support`);
      await page.getByRole("button", { name: "Load more", exact: true }).click();
      await expect
        .poll(() => page.getByRole("button", { name: "Load more", exact: true }).count())
        .toBe(0);
      const ticket = await json<PublicApiOutputs["support"]["tickets"]["create"]>(
        request("identity", "/api/v1/support/tickets", {
          token: customer.token,
          data: { subject: "Arrived after pagination", description: "New live ticket" },
        }),
      );
      const row = page.getByRole("row").filter({ hasText: "Arrived after pagination" });
      await row.waitFor();
      expect(
        await status(
          request("identity", `/api/v1/support/tickets/${ticket.id}/close`, {
            token: customer.token,
            data: {},
          }),
        ),
      ).toBe(200);
      await row.waitFor({ state: "detached" });
      if (!session) throw new Error("Operator login did not return a session");
      await sql`UPDATE identity.operator_sessions SET expires_at = now() - interval '1 second' WHERE token_hash = ${tokenHash(session.token)}`;
      await page.getByRole("button", { name: "Log out", exact: true }).click();
      await expect.poll(() => new URL(page.url()).pathname).toBe("/login");
    }, 8000);
  });

  test("publishes OpenAPI 3.1 and serves frontend assets", async () => {
    const response = await request("web", "/openapi.json");
    const spec = (await response.json()) as {
      openapi: string;
      paths: Record<string, { get?: unknown; post?: { description?: string } }>;
    };
    expect(spec.openapi).toMatch(/^3\.1\./);
    expect(spec.paths["/auth/login"]?.post?.description).toBeTruthy();
    expect(spec.paths["/extensions"]?.post).toBeDefined();
    expect(spec.paths["/billing/account"]?.get).toBeDefined();
    const html = await (await request("web", "/")).text();
    const asset = html.match(/src="([^"]+\.js)"/)?.[1];
    if (!asset) throw new Error("Built HTML has no JavaScript asset");
    expect(await status(request("web", asset))).toBe(200);
  });

  test("serves browser deep links without masking missing assets or API routes", async () => {
    for (const path of ["/login", "/signup", "/extensions", "/members", "/calls?q=101"]) {
      const response = await request("web", path);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("text/html");
    }
    for (const path of [
      "/assets/missing.js",
      "/api/v1/missing",
      "/internal/missing",
      "/missing.css",
    ]) {
      expect(await status(request("web", path))).toBe(404);
    }
  });

  test("browser business hours and blocked callers save picked values", async () => {
    const owner = await signupWithPlan("browser-hours@example.test");
    expect(
      await status(
        request("pbx", "/api/v1/extensions", {
          token: owner.token,
          data: { number: "101", displayName: "Front desk" },
        }),
      ),
    ).toBe(201);
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      page.setDefaultTimeout(5000);
      await page.context().request.post(`${origin}/api/v1/auth/login`, {
        data: { email: "browser-hours@example.test", password: "a-secure-test-password" },
      });
      await page.goto(`${origin}/call-features`);
      await page.getByRole("button", { name: "Add call feature", exact: true }).click();
      await page.getByLabel("Type", { exact: true }).click();
      await page.getByRole("option", { name: "Business hours", exact: true }).click();
      await page.getByLabel("Name", { exact: true }).fill("Office hours");
      const addHours = page.getByRole("button", { name: "Add hours", exact: true });
      await addHours.nth(0).click(); // Monday keeps the default 09:00-17:00.
      await addHours.nth(1).click();
      // Tuesday runs to the end of the day, which the picker shows as 23:59.
      const tuesday = page.getByLabel("Tuesday open hours 1", { exact: true });
      // Confirming the opening time moves focus to the closing time.
      const opens = tuesday.and(page.getByPlaceholder("Opens"));
      await opens.click();
      await opens.fill("08:30");
      await opens.press("Enter");
      await expect
        .poll(() => page.evaluate("document.activeElement?.getAttribute('placeholder')"))
        .toBe("Closes");
      await page.keyboard.press("ControlOrMeta+a");
      await page.keyboard.type("23:59");
      await page.keyboard.press("Enter");
      await page.getByLabel("During open hours", { exact: true }).click();
      await page.getByRole("option", { name: "101 - Front desk", exact: true }).click();
      await page.getByRole("button", { name: "Save", exact: true }).click();
      await page.getByRole("cell", { name: "Business hours", exact: true }).waitFor();
      const features = await json<PublicApiOutputs["callFeatures"]["list"]>(
        request("pbx", "/api/v1/call-features", { token: owner.token }),
      );
      expect(features.map((feature) => feature.config)).toEqual([
        {
          kind: "schedule",
          hours: [
            { day: "mon", open: "09:00", close: "17:00" },
            { day: "tue", open: "08:30", close: "24:00" },
          ],
          openDestination: "101",
          closedDestination: null,
        },
      ]);

      await page.goto(`${origin}/numbers`);
      const blocked = page.getByLabel("Blocked numbers", { exact: true });
      await blocked.click();
      await blocked.pressSequentially("+15555550123");
      await blocked.press("Enter");
      await page.getByRole("button", { name: "Save blocked callers", exact: true }).click();
      await expect
        .poll(
          async () =>
            (
              await json<PublicApiOutputs["callerBlocklist"]["get"]>(
                request("pbx", "/api/v1/caller-blocklist", { token: owner.token }),
              )
            ).numbers,
        )
        .toEqual(["+15555550123"]);
    } finally {
      await browser.close();
    }
  });

  test("browser login protects routes, survives navigation, and clears the session on logout", async () => {
    await signup("browser-login@example.test");
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      page.setDefaultTimeout(5000);
      page.on("pageerror", (error) => console.error("browser_error", error.message));
      page.on("console", (message) => {
        if (message.type() === "error") console.error("browser_console", message.text());
      });
      await page.goto(`${origin}/members`);
      await expect.poll(() => new URL(page.url()).pathname, { timeout: 5000 }).toBe("/login");
      await page.getByTestId("login-email").fill("browser-login@example.test");
      await page.getByTestId("login-password").fill("wrong-password");
      await page.getByTestId("login-submit").click();
      await page.getByRole("alert").filter({ hasText: "Invalid email or password" }).waitFor();
      await page.getByTestId("login-password").fill("a-secure-test-password");
      await page.getByTestId("login-submit").click();
      await page.getByRole("heading", { name: "Dashboard", exact: true }).waitFor();
      await page.getByTestId("softphone-call").waitFor();
      await page.getByRole("link", { name: "Members", exact: true }).click();
      await page.getByRole("heading", { name: "Members", exact: true }).waitFor();
      await page.reload();
      await page.getByRole("heading", { name: "Members", exact: true }).waitFor();
      await page.getByRole("button", { name: "Log out", exact: true }).click();
      await expect.poll(() => new URL(page.url()).pathname).toBe("/login");
      await page.goto(`${origin}/members`);
      await expect.poll(() => new URL(page.url()).pathname).toBe("/login");
    } finally {
      await browser.close();
    }
  });

  test("browser signup, member creation, and extension assignment preserve creation-only credentials", async () => {
    await withPage(async (page) => {
      await page.goto(`${origin}/signup`);
      await page.getByLabel("Business name", { exact: true }).fill("React business");
      await page.getByLabel("Name", { exact: true }).fill("React Admin");
      await page.getByLabel("Timezone", { exact: true }).fill("America/New_York");
      await page.getByLabel("Email", { exact: true }).fill("react-admin@example.test");
      await page.getByLabel("Password", { exact: true }).fill("react-admin-password");
      await page.getByRole("button", { name: "Create business", exact: true }).click();
      await page.getByRole("heading", { name: "Billing", exact: true }).waitFor();
      await page.getByRole("status").filter({ hasText: "Billing status: pending" }).waitFor();
      await page.getByRole("link", { name: "Support", exact: true }).waitFor();
      expect(await page.getByRole("link", { name: "Dashboard", exact: true }).count()).toBe(0);
      expect(await page.getByTestId("softphone-call").count()).toBe(0);
      await page.goto(`${origin}/members`);
      await expect.poll(() => new URL(page.url()).pathname).toBe("/billing");
      const login = await request("identity", "/api/v1/auth/login", {
        data: { email: "react-admin@example.test", password: "react-admin-password" },
      });
      const session = (await login.json()) as PublicApiOutputs["auth"]["login"];
      await purchaseSignupPlan(session.token);
      await page.reload();
      await page.getByRole("status").filter({ hasText: "Billing status: active" }).waitFor();
      await page.getByTestId("softphone-call").waitFor();
      await page.getByRole("link", { name: "Members", exact: true }).click();
      await page.getByLabel("Name", { exact: true }).fill("React Member");
      await page.getByLabel("Email", { exact: true }).fill("react-member@example.test");
      await page.getByLabel("Initial password", { exact: true }).fill("react-member-password");
      await page.getByRole("button", { name: "Create member", exact: true }).click();
      await page.getByRole("row", { name: "React Member react-member@example.test" }).waitFor();
      await page.getByRole("link", { name: "Extensions", exact: true }).click();
      await page.getByLabel("Number", { exact: true }).fill("301");
      await page.getByLabel("Display name", { exact: true }).fill("React phone");
      await page.getByLabel("Assign to", { exact: true }).click();
      await page.getByRole("option", { name: "React Member", exact: true }).click();
      await page.getByRole("button", { name: "Create extension", exact: true }).click();
      const credentials = page.getByTestId("extension-credentials");
      await credentials.waitFor();
      expect(await credentials.innerText()).toContain("Password:");
      await page.getByRole("row", { name: "301 React phone" }).waitFor();
      await page.getByRole("link", { name: "Call history", exact: true }).click();
      await page.getByRole("heading", { name: "Call history", exact: true }).waitFor();
      await page.getByLabel("Phone number", { exact: true }).fill("201555");
      await page.getByRole("button", { name: "Search", exact: true }).click();
      await expect.poll(() => new URL(page.url()).searchParams.has("q")).toBe(true);
      await page.reload();
      expect(await page.getByLabel("Phone number", { exact: true }).inputValue()).toBe("201555");
      await page.getByRole("link", { name: "Extensions", exact: true }).click();
      await page.getByRole("row", { name: "301 React phone" }).waitFor();
      expect(await credentials.count()).toBe(0);
      await page.getByRole("button", { name: "Log out", exact: true }).click();
      await page.getByTestId("login-email").fill("react-member@example.test");
      await page.getByTestId("login-password").fill("react-member-password");
      await page.getByTestId("login-submit").click();
      await page.getByRole("heading", { name: "Dashboard", exact: true }).waitFor();
      await page.goto(`${origin}/members`);
      await page.getByRole("heading", { name: "Dashboard", exact: true }).waitFor();
      await page.goto(`${origin}/billing`);
      await page.getByText("Only a business administrator can manage the payment card.").waitFor();
      expect(await page.getByRole("form", { name: "Payment card" }).count()).toBe(0);
      await page.getByRole("status").filter({ hasText: "Billing status: active" }).waitFor();
    }, 5000);
  });

  test("softphone registers and unregisters on logout", async () => {
    const email = "browser-phone@example.test";
    const admin = await signupWithPlan(email);
    expect(
      await status(
        request("pbx", "/api/v1/extensions", {
          token: admin.token,
          data: {
            number: "401",
            displayName: "Browser phone",
            assignedUserId: admin.actor.userId,
          },
        }),
      ),
    ).toBe(201);
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      page.setDefaultTimeout(10_000);
      let unregistrations = 0;
      // Only the external SIP transport is simulated; SIP.js and HTTP services are real.
      await page.routeWebSocket("wss://sip.example.test:8443/**", (socket) => {
        socket.onMessage((frame) => {
          const message = frame.toString();
          if (!message.startsWith("REGISTER ")) return;
          const header = (name: string) => {
            const value = new RegExp(`^${name}: (.+)$`, "mi").exec(message)?.[1]?.trim();
            if (!value) throw new Error(`Missing SIP ${name} header`);
            return value;
          };
          const removing = /expires=0|Expires: 0/i.test(message);
          if (removing) unregistrations++;
          socket.send(
            [
              "SIP/2.0 200 OK",
              `Via: ${header("Via")}`,
              `From: ${header("From")}`,
              `To: ${header("To")};tag=browser-test`,
              `Call-ID: ${header("Call-ID")}`,
              `CSeq: ${header("CSeq")}`,
              `Contact: ${header("Contact")}`,
              `Expires: ${removing ? 0 : 600}`,
              "Content-Length: 0",
              "",
              "",
            ].join("\r\n"),
          );
        });
      });
      await page.context().request.post(`${origin}/api/v1/auth/login`, {
        data: { email, password: "a-secure-test-password" },
      });
      await page.goto(`${origin}/`);
      await page.getByRole("status").filter({ hasText: "Registered" }).waitFor();
      await page.getByRole("button", { name: "Log out", exact: true }).click();
      await page.getByTestId("login-email").waitFor();
      await expect.poll(() => unregistrations).toBeGreaterThan(0);
    } finally {
      await browser.close();
    }
  });

  test("main menu reaches every page without remounting the softphone", async () => {
    const email = "browser-menu@example.test";
    await signup(email);
    await withPage(async (page) => {
      await page.context().request.post(`${origin}/api/v1/auth/login`, {
        data: { email, password: "a-secure-test-password" },
      });
      await page.goto(`${origin}/`);
      await page.getByRole("heading", { name: "Dashboard", exact: true }).waitFor();
      const menu = page.getByRole("navigation", { name: "Main navigation" });
      // Ant Design's runtime styles apply only if they carry the CSP nonce.
      expect(
        await menu
          .getByRole("menu")
          .evaluate(
            (element) =>
              element.ownerDocument.defaultView?.getComputedStyle(element).backgroundColor,
          ),
      ).toBe("rgb(0, 21, 41)");
      // A remounted softphone would replace its audio element and lose this marker.
      await page.locator("audio").evaluate((audio) => audio.setAttribute("data-probe", "kept"));
      for (const [item, path] of [
        ["Extensions", "/extensions"],
        ["Voicemail", "/voicemail"],
        ["Members", "/members"],
        ["Call history", "/calls"],
        ["Billing", "/billing"],
        ["Support", "/support"],
        ["Dashboard", "/"],
      ] as const) {
        const entry = menu.getByRole("menuitem", { name: item, exact: true });
        await entry.click();
        await page.getByRole("heading", { name: item, exact: true }).waitFor();
        expect(new URL(page.url()).pathname).toBe(path);
        expect(await entry.getAttribute("class")).toContain("ant-menu-item-selected");
        expect(await page.locator('audio[data-probe="kept"]').count()).toBe(1);
      }
    }, 5000);
  });

  test("switching business sessions shows the current business's extensions", async () => {
    const first = await signupWithPlan("browser-first@example.test");
    await signupWithPlan("browser-second@example.test");
    expect(
      await status(
        request("pbx", "/api/v1/extensions", {
          token: first.token,
          data: { number: "501", displayName: "First business only" },
        }),
      ),
    ).toBe(201);
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      page.setDefaultTimeout(5000);
      await page.context().request.post(`${origin}/api/v1/auth/login`, {
        data: { email: "browser-first@example.test", password: "a-secure-test-password" },
      });
      await page.goto(`${origin}/extensions`);
      await page.getByRole("row", { name: "501 First business only" }).waitFor();
      await page.getByRole("button", { name: "Log out", exact: true }).click();
      await page.getByTestId("login-email").fill("browser-second@example.test");
      await page.getByTestId("login-password").fill("a-secure-test-password");
      await page.getByTestId("login-submit").click();
      await page.getByRole("heading", { name: "Dashboard", exact: true }).waitFor();
      await page.getByRole("link", { name: "Extensions", exact: true }).click();
      await page.getByText("No extensions yet.", { exact: true }).waitFor();
    } finally {
      await browser.close();
    }
  });

  test("session login, member assignment, RabbitMQ projection, secret bootstrap, and disable propagation", async () => {
    const admin = await signupWithPlan("admin@example.test");
    const other = await signupWithPlan("other@example.test");
    const createdMember = await request("identity", "/api/v1/users", {
      token: admin.token,
      data: { name: "Member", email: "member@example.test", password: "member-test-password" },
    });
    expect(createdMember.status).toBe(201);
    const member = (await createdMember.json()) as PublicApiOutputs["users"]["create"];
    const loginResponse = await request("identity", "/api/v1/auth/login", {
      data: { email: "member@example.test", password: "member-test-password" },
    });
    expect(loginResponse.status).toBe(200);
    const login = (await loginResponse.json()) as PublicApiOutputs["auth"]["login"];
    const created = await request("pbx", "/api/v1/extensions", {
      token: admin.token,
      data: { number: "101", displayName: "Member <phone>", assignedUserId: member.id },
    });
    expect(created.status).toBe(201);
    const extension = (await created.json()) as PublicApiOutputs["extensions"]["create"];
    expect(extension.sipPassword).toBeTruthy();
    expect(extension).not.toHaveProperty("sipHa1");
    const listing = await json<PublicApiOutputs["extensions"]["list"]>(
      request("pbx", "/api/v1/extensions", { token: admin.token }),
    );
    expect(listing).toHaveLength(1);
    expect(listing[0]).not.toHaveProperty("sipPassword");
    expect(listing[0]).not.toHaveProperty("sipHa1");
    const bootstrapResponse = await request("pbx", "/api/v1/me/softphone", { token: login.token });
    expect(bootstrapResponse.headers.get("cache-control")).toBe("no-store");
    const bootstrap = (await bootstrapResponse.json()) as PublicApiOutputs["softphone"];
    expect(bootstrap.authorizationHa1).toBe(
      sipHa1(extension.sipUsername, extension.realm, extension.sipPassword),
    );
    expect(await status(request("pbx", "/api/v1/me/softphone", { token: admin.token }))).toBe(404);
    expect(
      await status(
        request("pbx", "/api/v1/extensions", {
          token: login.token,
          data: { number: "102", displayName: "Denied" },
        }),
      ),
    ).toBe(403);
    expect(
      await status(
        request("pbx", "/api/v1/extensions", {
          token: other.token,
          data: { number: "101", displayName: "Denied assignment", assignedUserId: member.id },
        }),
      ),
    ).toBe(400);
    expect(
      await status(
        request("pbx", "/api/v1/extensions", {
          token: admin.token,
          data: { number: "102", displayName: "Duplicate assignment", assignedUserId: member.id },
        }),
      ),
    ).toBe(409);
    expect(await json(request("pbx", "/api/v1/extensions", { token: other.token }))).toEqual([]);

    await eventually(async () => {
      const response = await request("telephony", `/api/v1/runtime/extensions/${extension.id}`, {
        token: admin.token,
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ revision: 1 });
    });
    const xmlRequest = (authorization = `Bearer ${internalToken}`) =>
      fetch(`${required(urls, "telephony")}/internal/freeswitch/xml`, {
        method: "POST",
        headers: {
          authorization,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          section: "directory",
          domain: extension.realm,
          user: extension.sipUsername,
        }),
      });
    expect(await (await xmlRequest()).text()).toContain("Member &lt;phone&gt;");
    const basic = (user: string, password: string) =>
      `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}`;
    expect(await (await xmlRequest(basic("freeswitch", internalToken))).text()).toContain(
      "a1-hash",
    );
    expect(await status(xmlRequest(basic("freeswitch", "wrong-password")))).toBe(401);
    expect(await status(xmlRequest(basic("other", internalToken)))).toBe(401);
    expect(await status(request("telephony", "/internal/freeswitch/xml", { data: {} }))).toBe(401);
    const disabled = await request("pbx", `/api/v1/extensions/${extension.id}`, {
      method: "PATCH",
      token: admin.token,
      data: { enabled: false },
    });
    expect(disabled.status).toBe(200);
    await eventually(async () => expect(await (await xmlRequest()).text()).toContain("not found"));
    expect(await status(request("pbx", "/api/v1/me/softphone", { token: login.token }))).toBe(404);

    // Replay an older snapshot with a fresh event ID: it must not re-enable the extension.
    const replayId = randomUUID();
    await sql`INSERT INTO pbx.outbox (id, type, aggregate_id, aggregate_version, payload)
      SELECT ${replayId}, type, aggregate_id, aggregate_version, payload
      FROM pbx.outbox WHERE aggregate_id = ${extension.id} AND aggregate_version = 1 LIMIT 1`;
    await eventually(async () =>
      expect((await sql`SELECT id FROM telephony.inbox WHERE id = ${replayId}`).length).toBe(1),
    );
    expect(await (await xmlRequest()).text()).toContain("not found");

    const cookie = `pbx_session=${login.token}`;
    expect(await status(request("identity", "/api/v1/auth/me", { headers: { cookie } }))).toBe(200);
    expect(
      await status(request("identity", "/api/v1/auth/logout", { token: login.token, data: {} })),
    ).toBe(200);
    expect(await status(request("identity", "/api/v1/auth/me", { token: login.token }))).toBe(401);
  });

  test("session detail separates reused tenant IDs, orders legs, and rejects inaccessible sessions", async () => {
    const a = await signup("session-a@example.test");
    const b = await signup("session-b@example.test");
    const c = await signup("session-c@example.test");
    const sessionId = randomUUID();
    for (const [businessId, start, end] of [
      [a.actor.businessId, 1700000010, 1700000030],
      [a.actor.businessId, 1700000000, 1700000020],
      [b.actor.businessId, 1700000100, 1700000120],
    ] as const) {
      expect(
        await status(
          request("telephony", "/internal/freeswitch/cdr", {
            token: internalToken,
            data: {
              variables: {
                uuid: randomUUID(),
                pbx_session_id: sessionId,
                pbx_business_id: businessId,
                pbx_direction: "internal",
                pbx_external: "false",
                sip_from_user: "101",
                destination_number: "102",
                start_epoch: String(start),
                end_epoch: String(end),
                billsec: "0",
              },
            },
          }),
        ),
      ).toBe(202);
    }
    await eventually(async () => {
      const response = await request("calls-media", `/api/v1/calls/${sessionId}`, {
        token: a.token,
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        id: sessionId,
        startedAt: "2023-11-14T22:13:20.000Z",
        endedAt: "2023-11-14T22:13:50.000Z",
        legs: [
          { startedAt: "2023-11-14T22:13:20.000Z" },
          { startedAt: "2023-11-14T22:13:30.000Z" },
        ],
      });
      const other = await request("calls-media", `/api/v1/calls/${sessionId}`, { token: b.token });
      expect(other.status).toBe(200);
      expect(await other.json()).toMatchObject({ legs: [{ businessId: b.actor.businessId }] });
      expect(
        await sql`SELECT count(*)::int AS count FROM calls_media.call_sessions WHERE id = ${sessionId}`,
      ).toMatchObject([{ count: 2 }]);
    });
    for (const path of [sessionId, randomUUID()])
      expect(
        await status(request("calls-media", `/api/v1/calls/${path}`, { token: c.token })),
      ).toBe(404);
    expect(await status(request("calls-media", "/api/v1/calls/invalid", { token: a.token }))).toBe(
      400,
    );
  });

  test("CDR acknowledgement is durable, every external leg is retained, retries deduplicate, and history searches/page correctly", async () => {
    const admin = await signup("calls@example.test");
    const sessionId = randomUUID();
    const legs = [randomUUID(), randomUUID()] as const;
    const consumer = required(running, "calls-media");
    const exited = once(consumer, "exit");
    consumer.kill("SIGTERM");
    await exited;
    // Ingestion must acknowledge durably while the history consumer is unavailable.
    for (const [i, legId] of legs.entries()) {
      const data = {
        variables: {
          uuid: legId,
          pbx_session_id: sessionId,
          pbx_business_id: admin.actor.businessId,
          pbx_direction: "outgoing",
          pbx_external: "true",
          pbx_vendor: "us",
          is_outbound: "true",
          sip_from_user: "101",
          destination_number: `+1201555010${i}`,
          start_epoch: "1700000000",
          answer_epoch: "1700000002",
          end_epoch: String(1700000012 + i),
          billsec: String(10 + i),
        },
      };
      for (let attempt = 0; attempt < 2; attempt++) {
        const response = await request("telephony", "/internal/freeswitch/cdr", {
          token: internalToken,
          data,
        });
        expect(response.status).toBe(202);
        expect(await response.json()).toMatchObject({ stored: attempt === 0 });
      }
    }
    await startService("calls-media");
    await eventually(async () => {
      const response = await request("calls-media", "/api/v1/calls?q=201555&direction=outgoing", {
        token: admin.token,
      });
      expect(response.status).toBe(200);
      const result = (await response.json()) as PublicApiOutputs["calls"]["list"];
      expect(result.items).toHaveLength(2);
      expect(result.items[0]).toMatchObject({ chargeCents: null, external: true });
    });
    const first = await json<PublicApiOutputs["calls"]["list"]>(
      request("calls-media", "/api/v1/calls?limit=1", { token: admin.token }),
    );
    expect(first.nextCursor).toBeTruthy();
    const second = await json<PublicApiOutputs["calls"]["list"]>(
      request("calls-media", `/api/v1/calls?limit=1&cursor=${first.nextCursor}`, {
        token: admin.token,
      }),
    );
    expect(second.items).toHaveLength(1);
    expect(second.items[0]?.id).toBeTypeOf("string");
    expect(first.items[0]?.id).toBeTypeOf("string");
    expect(second.items[0]?.id).not.toBe(first.items[0]?.id);
    expect(second.nextCursor).toBeNull();
    // Rated amounts are fractional cents and must reach the API exactly, without float rounding.
    await sql`UPDATE calls_media.call_legs SET cost_cents = 0.508, charge_cents = 6.6
      WHERE source_leg_id = ${legs[0]}`;
    const rated = await json<PublicApiOutputs["calls"]["list"]>(
      request("calls-media", "/api/v1/calls?q=201555", { token: admin.token }),
    );
    expect(rated.items.find((item) => item.sourceLegId === legs[0])).toMatchObject({
      billableSeconds: 30,
      costCents: "0.508",
      chargeCents: "6.6",
    });
    expect(
      await sql`SELECT count(*)::int AS count FROM telephony.outbox WHERE payload->>'sourceLegId' IN ${sql([...legs])}`,
    ).toMatchObject([{ count: 2 }]);
    // Billing receives the same accounting independently and keeps each external leg once.
    await eventually(async () => {
      const usage = await sql`SELECT source_leg_id, answered_seconds, caller,
        started_at = '2023-11-14T22:13:20Z'::timestamptz AS correct_start FROM billing.usage_legs
        WHERE business_id = ${admin.actor.businessId}`;
      expect(usage).toHaveLength(2);
      expect(usage).toEqual(
        expect.arrayContaining(
          legs.map((legId, i) => ({
            source_leg_id: legId,
            answered_seconds: 10 + i,
            caller: "101",
            correct_start: true,
          })),
        ),
      );
    });
  });

  test("Kamailio dialog records reach call history once as internal legs", async () => {
    const admin = await signup("kamailio-cdr@example.test");
    const callId = randomUUID();
    const insert = () => sql`INSERT INTO telephony.kamailio_cdrs
      (call_id, from_tag, business_id, caller, callee, started_at, answered_at, ended_at, sip_code)
      VALUES (${callId}, 'tag', ${admin.actor.businessId}, '102', '101',
        '2026-11-12T12:00:00Z', '2026-11-12T12:00:02Z', '2026-11-12T12:00:33Z', 200)
      ON CONFLICT DO NOTHING`;
    await insert();
    await eventually(async () => {
      const result = await json<PublicApiOutputs["calls"]["list"]>(
        request("calls-media", "/api/v1/calls", { token: admin.token }),
      );
      expect(result.items).toMatchObject([
        {
          source: "kamailio",
          direction: "internal",
          caller: "102",
          callee: "101",
          answeredSeconds: 31,
          billableSeconds: 36,
          outcome: "answered",
        },
      ]);
    });
    expect(await sql`SELECT id FROM telephony.kamailio_cdrs WHERE call_id = ${callId}`).toEqual([]);
    // A spooled copy of the same dialog, as after an insert that timed out but committed.
    const epoch = (iso: string) => Date.parse(iso) / 1000;
    const spooled = {
      callId,
      fromTag: "tag",
      businessId: admin.actor.businessId,
      extensionId: "",
      caller: "102",
      callee: "101",
      startedAt: epoch("2026-11-12T12:00:00Z"),
      answeredAt: epoch("2026-11-12T12:00:02Z"),
      endedAt: epoch("2026-11-12T12:00:33Z"),
      sipCode: 200,
    };
    const replay = await request("telephony", "/internal/kamailio/cdr", {
      token: internalToken,
      data: spooled,
    });
    expect(replay.status).toBe(202);
    await eventually(async () =>
      expect(await sql`SELECT id FROM telephony.kamailio_cdrs WHERE call_id = ${callId}`).toEqual(
        [],
      ),
    );
    expect(
      await sql`SELECT count(*)::int AS legs FROM telephony.outbox
        WHERE payload->>'source' = 'kamailio' AND payload->>'businessId' = ${admin.actor.businessId}`,
    ).toEqual([{ legs: 1 }]);
  });

  test("published events and processed event ids are pruned after their retention", async () => {
    const outbox = { stale: randomUUID(), recent: randomUUID() };
    const inbox = { stale: randomUUID(), recent: randomUUID() };
    await sql`INSERT INTO telephony.outbox (id, type, aggregate_id, aggregate_version, payload, occurred_at, published)
      VALUES (${outbox.stale}, 'call.leg.ended', ${randomUUID()}, 1, '{}', now() - interval '2 days', true),
        (${outbox.recent}, 'call.leg.ended', ${randomUUID()}, 1, '{}', now() - interval '1 hour', true)`;
    await sql`INSERT INTO telephony.inbox (id, received_at)
      VALUES (${inbox.stale}, now() - interval '8 days'), (${inbox.recent}, now() - interval '6 days')`;
    await restartService("telephony");
    await eventually(async () => {
      expect(
        await sql`SELECT id FROM telephony.outbox WHERE id IN (${outbox.stale}, ${outbox.recent})`,
      ).toEqual([{ id: outbox.recent }]);
      expect(
        await sql`SELECT id FROM telephony.inbox WHERE id IN (${inbox.stale}, ${inbox.recent})`,
      ).toEqual([{ id: inbox.recent }]);
    });
  });

  test("leg events consumed in batches are stored once each with their sessions merged", async () => {
    const { actor } = await signup("leg-batches@example.test");
    const businessId = actor.businessId;
    const sessions = Array.from({ length: 30 }, () => randomUUID());
    const end = Date.now();
    // More legs than one batch holds, each delivered twice, spread over shared sessions.
    const legs: CallLegEnded[] = Array.from({ length: 150 }, (_, index) => ({
      source: "kamailio",
      sourceLegId: randomUUID(),
      sessionId: sessions[index % sessions.length]!,
      businessId,
      direction: "internal",
      caller: "101",
      callee: "102",
      extensionId: null,
      extensionIds: [],
      did: null,
      external: false,
      vendor: null,
      startedAt: new Date(end - 60_000 - index * 1000).toISOString(),
      answeredAt: null,
      endedAt: new Date(end - index * 1000).toISOString(),
      answeredSeconds: 0,
      outcome: "no_answer",
    }));
    vi.stubEnv("AMQP_URL", rabbit.getAmqpUrl());
    const { connection, channel } = await broker();
    vi.unstubAllEnvs();
    connection.removeAllListeners("close");
    try {
      const failed = async () => (await channel.checkQueue("calls_media.legs.failed")).messageCount;
      const failedBefore = await failed();
      const send = (body: unknown) =>
        new Promise<void>((resolve, reject) =>
          channel.publish(
            "pbx.events",
            "call.leg.ended",
            Buffer.from(JSON.stringify(body)),
            { persistent: true },
            (error) => (error ? reject(error) : resolve()),
          ),
        );
      for (const leg of [...legs, ...legs])
        await send({
          id: randomUUID(),
          type: "call.leg.ended",
          contractVersion: 1,
          aggregateId: leg.sessionId,
          aggregateVersion: 1,
          occurredAt: new Date().toISOString(),
          payload: leg,
        });
      await send({ id: "not-an-event" });
      await eventually(async () => {
        expect(
          await sql`SELECT count(*)::int AS legs FROM calls_media.call_legs WHERE business_id = ${businessId}`,
        ).toEqual([{ legs: legs.length }]);
        expect(
          await sql`SELECT count(*)::int AS legs FROM billing.usage_legs WHERE business_id = ${businessId}`,
        ).toEqual([{ legs: legs.length }]);
        expect(
          await sql`SELECT count(*)::int AS sessions FROM calls_media.call_sessions s
            JOIN (SELECT session_id, min(started_at) AS started, max(ended_at) AS ended
              FROM calls_media.call_legs WHERE business_id = ${businessId} GROUP BY session_id) l
              ON l.session_id = s.id
            WHERE s.business_id = ${businessId} AND s.started_at = l.started AND s.ended_at = l.ended`,
        ).toEqual([{ sessions: sessions.length }]);
        expect(await failed()).toBe(failedBefore + 1);
      });
    } finally {
      await connection.close();
    }
  });

  test("a direct call between extensions is found by either extension", async () => {
    const owner = await signupWithPlan("kamailio-extensions@example.test");
    const businessId = owner.actor.businessId;
    const ids: Record<string, string> = {};
    for (const number of ["103", "104"]) {
      const response = await request("pbx", "/api/v1/extensions", {
        token: owner.token,
        method: "POST",
        data: { number, displayName: `Ext ${number}` },
      });
      expect(response.status).toBe(201);
      ids[number] = ((await response.json()) as PublicApiOutputs["extensions"]["create"]).id;
    }
    await eventually(async () =>
      expect(
        await sql`SELECT number FROM telephony.sip_directory
          WHERE business_id = ${businessId} ORDER BY number`,
      ).toEqual([{ number: "103" }, { number: "104" }]),
    );
    await sql`INSERT INTO telephony.kamailio_cdrs
      (call_id, from_tag, business_id, extension_id, caller, callee, started_at, answered_at,
       ended_at, sip_code)
      VALUES (${randomUUID()}, 'tag', ${businessId}, ${ids["104"]!}, '104', '103',
        '2026-11-12T12:00:00Z', '2026-11-12T12:00:02Z', '2026-11-12T12:00:33Z', 200)`;
    for (const number of ["103", "104"]) {
      await eventually(async () => {
        const result = await json<PublicApiOutputs["calls"]["list"]>(
          request("calls-media", `/api/v1/calls?extensionId=${ids[number]!}`, {
            token: owner.token,
          }),
        );
        expect(result.items).toMatchObject([
          { caller: "104", callee: "103", extensionIds: [ids["104"], ids["103"]] },
        ]);
      });
    }
  });

  test("external destinations, simultaneous numbers, and outbound routing reach telephony", async () => {
    const owner = await signupWithPlan("pstn-outbound@example.test");
    const businessId = owner.actor.businessId;
    const post = (path: string, data: unknown, method = "POST") =>
      request("pbx", path, { token: owner.token, method, data });
    const created: Record<string, string> = {};
    for (const number of ["101", "102"]) {
      const response = await post("/api/v1/extensions", { number, displayName: `Ext ${number}` });
      expect(response.status).toBe(201);
      created[number] = ((await response.json()) as PublicApiOutputs["extensions"]["create"]).id;
    }
    expect(
      await status(
        post(`/api/v1/extensions/${created["101"]}`, { simultaneousNumbers: ["123"] }, "PATCH"),
      ),
    ).toBe(400);
    const patched = await post(
      `/api/v1/extensions/${created["101"]}`,
      { forwardNoAnswer: "+12125550199", simultaneousNumbers: ["+12125550188"] },
      "PATCH",
    );
    expect(patched.status).toBe(200);
    expect(await patched.json()).toMatchObject({
      forwardNoAnswer: "+12125550199",
      simultaneousNumbers: ["+12125550188"],
    });
    // Ringing an external number makes Kamailio hand the extension's calls to FreeSWITCH.
    await eventually(async () =>
      expect(
        await sql`SELECT number, bridge FROM telephony.kamailio_dial WHERE business_id = ${businessId} ORDER BY number`,
      ).toEqual([
        { number: "101", bridge: 1 },
        { number: "102", bridge: 0 },
      ]),
    );
    const xml = await (
      await fetch(`${required(urls, "telephony")}/internal/freeswitch/xml`, {
        method: "POST",
        headers: {
          authorization: `Basic ${Buffer.from(`freeswitch:${internalToken}`).toString("base64")}`,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          section: "dialplan",
          "Caller-Context": `business_${businessId}`,
          "Caller-Destination-Number": "+12125550199",
          variable_pbx_business_id: businessId,
        }),
      })
    ).text();
    expect(xml).toContain("sofia/internal/+12125550199@${pbx_kamailio}");

    // Menus can repeat themselves; ring groups take an overall timeout.
    const menu = await post("/api/v1/call-features", {
      name: "Menu",
      config: {
        kind: "ivr_menu",
        entries: { "1": "+12125550199", "9": "repeat" },
        timeoutSeconds: 5,
        repeats: 0,
        timeoutDestination: "repeat",
        invalidDestination: "repeat",
      },
    });
    expect(menu.status).toBe(201);
    const group = await post("/api/v1/call-features", {
      name: "Group",
      config: {
        kind: "ring_group",
        strategy: "sequential",
        members: [{ number: "102", seconds: 15 }],
        timeoutSeconds: 10,
        noAnswerDestination: "repeat",
      },
    });
    expect(group.status).toBe(400);

    const outbound = async (dialed: string) => {
      const response = await request("telephony", "/internal/calls/outbound", {
        token: internalToken,
        data: { businessId, dialed },
      });
      return `${response.status} ${await response.text()}`;
    };
    expect(await outbound("2125550199")).toBe("403 no_caller_id;+12125550199");
    expect(await outbound("441234567")).toBe("403 unroutable;");
    await sql`INSERT INTO telephony.numbers (id, business_id, e164, status, revision)
      VALUES (${randomUUID()}, ${businessId}, '+16315550142', 'active', 1)`;
    expect(await outbound("2125550199")).toBe("200 us;+12125550199;+16315550142");
    expect(await outbound("12045550100")).toBe("403 international_not_enabled;+12045550100");

    // Kamailio's PSTN legs are outgoing, external, and carry their vendor.
    await sql`INSERT INTO telephony.kamailio_cdrs
      (call_id, from_tag, business_id, caller, callee, started_at, answered_at, ended_at, sip_code, vendor, did)
      VALUES (${randomUUID()}, 'tag', ${businessId}, '101', '+12125550199',
        '2026-11-12T12:00:00Z', '2026-11-12T12:00:02Z', '2026-11-12T12:00:12Z', 200, 'us', '+16315550142')`;
    // A refused call is recorded as blocked and is not billed.
    await sql`INSERT INTO telephony.kamailio_cdrs
      (call_id, from_tag, business_id, caller, callee, started_at, ended_at, sip_code, blocked)
      VALUES (${randomUUID()}, 'tag', ${businessId}, '101', '+12045550100',
        '2026-11-12T12:01:00Z', '2026-11-12T12:01:00Z', 403, true)`;
    await eventually(async () => {
      const history = await json<PublicApiOutputs["calls"]["list"]>(
        request("calls-media", "/api/v1/calls", { token: owner.token }),
      );
      expect(history.items).toMatchObject([
        { direction: "outgoing", external: false, vendor: null, outcome: "blocked" },
        { direction: "outgoing", external: true, vendor: "us", did: "+16315550142" },
      ]);
    });
  });

  test("deleting an extension clears routes to it and frees its number and capacity", async () => {
    const owner = await signupWithPlan("extension-delete@example.test");
    const businessId = owner.actor.businessId;
    const post = (path: string, data: unknown, method = "POST") =>
      request("pbx", path, { token: owner.token, method, data });
    const create = async (number: string) => {
      const response = await post("/api/v1/extensions", { number, displayName: `Ext ${number}` });
      expect(response.status).toBe(201);
      return ((await response.json()) as PublicApiOutputs["extensions"]["create"]).id;
    };
    const first = await create("101");
    const second = await create("102");
    expect(
      await status(post(`/api/v1/extensions/${first}`, { forwardBusy: "vm:102" }, "PATCH")),
    ).toBe(200);
    const group = await post("/api/v1/call-features", {
      name: "Group",
      config: {
        kind: "ring_group",
        strategy: "simultaneous",
        members: [{ number: "102", seconds: 15 }],
        noAnswerDestination: "102",
      },
    });
    expect(group.status).toBe(201);
    const groupId = ((await group.json()) as PublicApiOutputs["callFeatures"]["create"]).id;
    expect(await status(post(`/api/v1/extensions/${second}`, {}, "DELETE"))).toBe(200);
    // Forwarding to it is cleared, and the group loses its only member and its action.
    const features = await json<PublicApiOutputs["callFeatures"]["list"]>(
      request("pbx", "/api/v1/call-features", { token: owner.token }),
    );
    expect(features.find((feature) => feature.id === groupId)?.config).toMatchObject({
      members: [],
      noAnswerDestination: null,
    });
    expect(await status(post(`/api/v1/extensions/${second}`, {}, "DELETE"))).toBe(404);
    const listed = await json<PublicApiOutputs["extensions"]["list"]>(
      request("pbx", "/api/v1/extensions", { token: owner.token }),
    );
    expect(listed.map((extension) => [extension.number, extension.forwardBusy])).toEqual([
      ["101", null],
    ]);
    // The number is free again, and the deleted extension no longer authenticates.
    const replacement = await create("102");
    await eventually(async () =>
      expect(
        await sql`SELECT id, enabled, deleted FROM telephony.sip_directory
          WHERE business_id = ${businessId} AND number = '102' ORDER BY deleted`,
      ).toEqual([
        { id: replacement, enabled: true, deleted: false },
        { id: second, enabled: false, deleted: true },
      ]),
    );
  });

  test("deleting the last extension cancels every subscription through the durable outbox", async () => {
    const owner = await signupWithPlan("departure@example.test");
    const businessId = owner.actor.businessId;
    await request("billing", "/api/v1/billing/subscriptions", {
      token: owner.token,
      data: { requestId: randomUUID(), product: "call_recording", quantity: 1 },
    });
    const ids: string[] = [];
    for (const number of ["101", "102"]) {
      const extension = await json<PublicApiOutputs["extensions"]["create"]>(
        request("pbx", "/api/v1/extensions", {
          token: owner.token,
          data: { number, displayName: number },
        }),
      );
      ids.push(extension.id);
    }
    expect(
      await status(
        request("pbx", `/api/v1/extensions/${ids[0]}`, { token: owner.token, method: "DELETE" }),
      ),
    ).toBe(200);
    expect(
      await sql`SELECT count(*)::int AS n FROM pbx.outbox WHERE type = 'business.departed' AND aggregate_id = ${businessId}`,
    ).toEqual([{ n: 0 }]);
    expect(
      await status(
        request("pbx", `/api/v1/extensions/${ids[1]}`, { token: owner.token, method: "DELETE" }),
      ),
    ).toBe(200);
    await eventually(async () =>
      expect(
        await sql`SELECT renew FROM billing.subscription_items WHERE business_id = ${businessId}`,
      ).toEqual([{ renew: false }, { renew: false }]),
    );
  });

  test("the public price list is served from the rate decks shipped in the billing artifact", async () => {
    const response = await request("billing", "/api/v1/billing/catalog");
    expect(response.status).toBe(200);
    const catalog = (await response.json()) as PublicApiOutputs["catalog"];
    expect(catalog.destinations).toContainEqual(
      expect.objectContaining({ prefix: "1204", region: "international", pricePerMinute: "0.05" }),
    );
  });

  test("public pricing shows live billing rates before signup without a session", async () => {
    const response = await request("billing", "/api/v1/billing/catalog");
    const catalog = (await response.json()) as PublicApiOutputs["catalog"];
    await withPage(async (page) => {
      await page.goto(`${origin}/pricing`);
      await page.getByText(`$${catalog.plan.price}`, { exact: true }).waitFor();
      expect(new URL(page.url()).pathname).toBe("/pricing");
      expect(await page.getByRole("main").innerText()).toContain(
        `${catalog.plan.includedExtensions} extensions and ${catalog.plan.includedUsMinutes} shared US minutes`,
      );
      for (const [label, price] of [
        ["Local number", `$${catalog.phoneNumbers.local}`],
        ["Toll-free number", `$${catalog.phoneNumbers.tollFree}`],
        ["Incoming toll-free calls", `$${catalog.usage.incomingTollFreePerMinute} / min`],
      ] as const) {
        expect(await page.getByRole("row").filter({ hasText: label }).innerText()).toContain(price);
      }
      expect(await page.context().cookies()).toEqual([]);
      await page.getByRole("link", { name: "Sign up", exact: true }).click();
      await page.getByRole("heading", { name: "Create a business" }).waitFor();
    });
  });

  test("phone numbers require a session and start empty for a new business", async () => {
    expect(await status(request("provisioning", "/api/v1/numbers"))).toBe(401);
    const admin = await signup("numbers@example.test");
    const response = await request("provisioning", "/api/v1/numbers", { token: admin.token });
    expect(response.status).toBe(200);
    expect((await response.json()) as PublicApiOutputs["numbers"]["list"]).toEqual({ items: [] });
  });

  test("missing billing accounts report pending without provisioning on GET", async () => {
    const config = await request("web", "/config.json");
    expect(config.headers.get("cache-control")).toBe("no-store");
    expect(Object.keys((await config.json()) as Record<string, unknown>)).toEqual(["stripeJsUrl"]);
    expect(await status(request("billing", "/api/v1/billing/account"))).toBe(401);
    const admin = await signup("billing@example.test", false);
    const response = await request("billing", "/api/v1/billing/account", { token: admin.token });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      businessId: admin.actor.businessId,
      status: "pending",
      timezone: "America/New_York",
    });
    expect(
      await sql`SELECT business_id FROM billing.accounts
      WHERE business_id = ${admin.actor.businessId}`,
    ).toEqual([]);
    expect(
      await status(
        request("web", "/api/v1/billing/account", {
          token: admin.token,
        }),
      ),
    ).toBe(404);
  });

  test("billing setup mutations require administrator authentication", async () => {
    const admin = await signup("billing-auth@example.test");
    await request("identity", "/api/v1/users", {
      token: admin.token,
      data: {
        name: "Member",
        email: "billing-member@example.test",
        password: "a-secure-test-password",
      },
    });
    const login = await request("identity", "/api/v1/auth/login", {
      data: { email: "billing-member@example.test", password: "a-secure-test-password" },
    });
    const member = (await login.json()) as { token: string };
    for (const path of [
      "/api/v1/billing/setup-intents",
      "/api/v1/billing/setup-intents/seti_unknown/complete",
    ]) {
      expect(await status(request("billing", path, { data: {} }))).toBe(401);
      expect(await status(request("billing", path, { token: member.token, data: {} }))).toBe(403);
    }
  });

  test("businesses without a confirmed first payment can only authenticate and pay", async () => {
    const { token, actor } = await signup("unpaid@example.test", false);
    const member = { name: "Member", email: "unpaid-member@example.test", password: "a-password" };
    for (const [service, path, data] of [
      ["identity", "/api/v1/users", undefined],
      ["identity", "/api/v1/users", member],
      ["pbx", "/api/v1/extensions", undefined],
      ["pbx", "/api/v1/extensions", { number: "101", displayName: "Blocked" }],
      ["pbx", "/api/v1/me/softphone", undefined],
      ["telephony", `/api/v1/runtime/extensions/${randomUUID()}`, undefined],
      ["calls-media", "/api/v1/calls", undefined],
    ] as const)
      expect((await request(service, path, { token, data })).status, path).toBe(402);
    expect(await status(request("identity", "/api/v1/auth/me", { token }))).toBe(200);
    expect(await status(request("billing", "/api/v1/billing/account", { token }))).toBe(200);
    // Past-due businesses keep access; only their outgoing calls are restricted.
    await activate(actor.businessId, new Date(Date.now() - 2 * 86_400_000));
    expect(await json(request("billing", "/api/v1/billing/account", { token }))).toMatchObject({
      status: "past_due",
    });
    expect(await status(request("pbx", "/api/v1/extensions", { token }))).toBe(200);
  });

  test("billing reports a provisioned pending account without exposing gateway identifiers", async () => {
    const admin = await signup("billing-pending@example.test", false);
    await sql`INSERT INTO billing.accounts
      (business_id, status, timezone, gateway_customer_id, setup_intent_id, payment_method_id)
      VALUES (${admin.actor.businessId}, 'pending', 'America/New_York',
        'cus_pending_test', 'seti_pending_test', 'pm_pending_test')`;
    const response = await request("billing", "/api/v1/billing/account", { token: admin.token });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      businessId: admin.actor.businessId,
      status: "pending",
      timezone: "America/New_York",
    });
  });

  test("database roles are restricted to their own schemas", async () => {
    for (const name of services) {
      const client = postgres(required(databases, name));
      try {
        await expect(client`CREATE SCHEMA forbidden`).rejects.toMatchObject({ code: "42501" });
        await expect(client`CREATE TABLE public.forbidden (id int)`).rejects.toMatchObject({
          code: "42501",
        });
        const other = name === "identity" ? "pbx.extensions" : "identity.users";
        await expect(client.unsafe(`SELECT * FROM ${other}`)).rejects.toMatchObject({
          code: "42501",
        });
      } finally {
        await client.end();
      }
    }
  });

  test
    .skipIf(!gatewayE2e)
    .each(["4242424242424242", "4000002500003155", "4000002760003184", "4000000000000341"])(
    "gateway iframe signup with %s reaches active without leaking card data",
    async (cardNumber) => {
      const email = `gateway-${crypto.randomUUID()}@example.test`;
      const admin = await signup(email, false);
      await withPage(async (page) => {
        page.setDefaultTimeout(10_000);
        const leaks: string[] = [];
        const violations: string[] = [];
        page.on("request", (request) => {
          if (new URL(request.url()).origin === origin && request.postData()?.includes(cardNumber))
            leaks.push(request.url());
        });
        await page.exposeFunction("cspFailure", (directive: string) => violations.push(directive));
        await page.addInitScript(`document.addEventListener("securitypolicyviolation", event => {
        void window.cspFailure(event.effectiveDirective + ": " + event.blockedURI);
      });`);
        await page.goto(`${origin}/login`);
        await page.getByTestId("login-email").fill(email);
        await page.getByTestId("login-password").fill("a-secure-test-password");
        await page.getByTestId("login-submit").click();
        await expect.poll(() => new URL(page.url()).pathname).toBe("/billing");
        const card = page.frameLocator('iframe[title="Secure card payment input frame"]');
        await card.getByLabel("Card number").waitFor();
        const [before] =
          await sql`SELECT setup_intent_id FROM billing.accounts WHERE business_id = ${admin.actor.businessId}`;
        await page.reload();
        await card.getByLabel("Card number").waitFor();
        expect(
          await sql`SELECT setup_intent_id FROM billing.accounts WHERE business_id = ${admin.actor.businessId}`,
        ).toEqual([before]);
        async function submit(number: string, expected: "active" | "declined") {
          await card.getByLabel("Card number").fill(number);
          await card.getByLabel("MM / YY").fill("12 / 30");
          await card.getByLabel("CVC", { exact: true }).fill("123");
          await card.getByLabel("ZIP", { exact: true }).fill("11790");
          await page.getByRole("button", { name: "Save payment card", exact: true }).click();
          const target =
            expected === "active"
              ? page.getByRole("status").filter({ hasText: "Billing status: active" })
              : page.getByRole("status").filter({ hasText: "The payment was declined" });
          const deadline = Date.now() + 30_000;
          while (Date.now() < deadline && !(await target.isVisible())) {
            const challenge = page.locator('iframe[title="3D Secure authentication"]');
            if (await challenge.count()) {
              await page
                .frameLocator('iframe[title="3D Secure authentication"]')
                .getByRole("button", { name: /complete|success|authenticate|authorize/i })
                .first()
                .click();
              await challenge.waitFor({ state: "detached" });
            } else await page.waitForTimeout(100);
          }
          await target.waitFor();
        }
        await submit(cardNumber, cardNumber.endsWith("0341") ? "declined" : "active");
        if (cardNumber.endsWith("0341")) {
          expect(
            await sql`SELECT status FROM billing.invoices WHERE business_id = ${admin.actor.businessId}`,
          ).toEqual([{ status: "void" }]);
          await page.getByRole("button", { name: "Use a different card", exact: true }).click();
          await card.getByLabel("Card number").waitFor();
          await submit("4242424242424242", "active");
        }
        expect(
          await sql`SELECT count(*)::int AS paid FROM billing.invoices WHERE business_id = ${admin.actor.businessId} AND status = 'paid'`,
        ).toEqual([{ paid: 1 }]);
        const [account] =
          await sql`SELECT gateway_customer_id FROM billing.accounts WHERE business_id = ${admin.actor.businessId}`;
        const chargesResponse = await fetch(
          `${process.env.STRIPE_API_URL}/v1/charges?customer=${encodeURIComponent(account?.gateway_customer_id)}&limit=100`,
          {
            headers: { authorization: `Bearer ${process.env.STRIPE_SECRET_KEY}` },
          },
        );
        expect(chargesResponse.status).toBe(200);
        const charges = (await chargesResponse.json()) as {
          data: { status: string; paid: boolean; customer: string }[];
        };
        expect(
          charges.data.filter(
            (charge) =>
              charge.customer === account?.gateway_customer_id &&
              charge.paid &&
              charge.status === "succeeded",
          ),
        ).toHaveLength(1);
        expect(leaks).toEqual([]);
        expect(violations).toEqual([]);
      });
    },
    60_000,
  );

  test("verified signup creates one base plan and schedules its first renewal", async () => {
    const admin = await signup("verified-onboarding@example.test", false);
    const response = await request("billing", "/api/v1/billing/setup-intents", {
      token: admin.token,
      data: {},
    });
    expect(response.status).toBe(200);
    const setup = (await response.json()) as PublicApiOutputs["setupIntents"]["create"];
    stripe.confirm(setup.setupIntentId);
    const charges = stripe.charged.size;
    const complete = () =>
      request("billing", `/api/v1/billing/setup-intents/${setup.setupIntentId}/complete`, {
        token: admin.token,
        method: "POST",
      });
    expect(await json(complete())).toEqual({ status: "active" });
    expect(await json(complete())).toEqual({ status: "active" });
    expect(stripe.charged.size).toBe(charges + 1);
    const subscriptions = await request("billing", "/api/v1/billing/subscriptions", {
      token: admin.token,
    });
    expect(await subscriptions.json()).toMatchObject({
      items: [{ product: "plan", status: "active" }],
    });
    expect(
      await status(
        request("billing", "/api/v1/billing/subscriptions", {
          token: admin.token,
          data: { requestId: randomUUID(), product: "plan" },
        }),
      ),
    ).toBe(409);
    expect(
      await sql`SELECT next_billing_at = paid_through AS scheduled FROM billing.accounts
      WHERE business_id = ${admin.actor.businessId}`,
    ).toEqual([{ scheduled: true }]);
  });

  test("cross-site and form-based authenticated mutations are rejected", async () => {
    expect(
      await status(
        request("identity", "/api/v1/auth/login", {
          data: { email: "a@example.test", password: "password" },
          headers: { origin: "https://attacker.test" },
        }),
      ),
    ).toBe(403);
    const response = await fetch(`${required(urls, "identity")}/api/v1/auth/logout`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "",
    });
    expect(response.status).toBe(415);
  });
});

describe("billing and number lifecycle regression", () => {
  test("provisioning directory RPC enforces internal access and confirms current number ownership", async () => {
    const owner = await signup("number-directory-owner@example.test", false);
    const other = await signup("number-directory-other@example.test", false);
    const businessId = owner.actor.businessId;
    const numberId = randomUUID();
    const number = "+16315550871";
    await sql`INSERT INTO provisioning.numbers (id, business_id, e164, kind, didww_did_id, next_attempt_at)
      VALUES (${numberId}, ${businessId}, ${number}, 'local', ${randomUUID()}, now() + interval '1 day')`;
    const expected = { numberId, businessId, number, status: "active" };
    for (const token of ["", owner.token])
      expect(
        await status(rpc("provisioning", "ownedNumber", { businessId, numberId }, token)),
      ).toBe(401);
    vi.stubEnv("PROVISIONING_URL", required(urls, "provisioning"));
    vi.stubEnv("INTERNAL_TOKEN", internalToken);
    try {
      const client = provisioningClient();
      expect(await client.ownedNumber({ businessId, numberId })).toEqual(expected);
      await expect(
        client.ownedNumber({ businessId: other.actor.businessId, numberId }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(
        client.ownedNumber({ businessId, numberId: randomUUID() }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      await sql`UPDATE provisioning.numbers SET status = 'release_scheduled', release_at = now() + interval '1 hour' WHERE id = ${numberId}`;
      expect(await client.ownedNumber({ businessId, numberId })).toEqual({
        ...expected,
        status: "release_scheduled",
      });
      await sql`UPDATE provisioning.numbers SET status = 'released' WHERE id = ${numberId}`;
      await expect(client.ownedNumber({ businessId, numberId })).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  test("billing entitlements RPC requires the internal token and reports purchased capacity", async () => {
    const admin = await signup("entitlements@example.test");
    const entitlements = (token = internalToken) =>
      rpc("billing", "entitlements", { businessId: admin.actor.businessId }, token);
    expect(await status(entitlements(admin.token))).toBe(401);
    expect(await json(entitlements())).toEqual({
      json: { extensionLimit: 0, internationalCalling: false, callRecording: false },
    });
    await registerTestCard(admin.token);
    for (const [product, quantity] of [
      ["plan", 1],
      ["extension", 3],
      ["international_calling", 1],
      ["call_recording", 1],
    ] as const) {
      expect(
        await status(
          request("billing", "/api/v1/billing/subscriptions", {
            token: admin.token,
            data: { requestId: randomUUID(), product, quantity },
          }),
        ),
      ).toBe(200);
    }
    const response = await entitlements();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      json: { extensionLimit: 8, internationalCalling: true, callRecording: true },
    });
  });

  test("extension capacity is enforced under concurrent creation and increases only after purchase", async () => {
    const admin = await signup("extension-capacity@example.test");
    await registerTestCard(admin.token);
    expect(
      await status(
        request("billing", "/api/v1/billing/subscriptions", {
          token: admin.token,
          data: { requestId: randomUUID(), product: "plan" },
        }),
      ),
    ).toBe(200);
    const create = (number: string) =>
      request("pbx", "/api/v1/extensions", {
        token: admin.token,
        data: { number, displayName: `Extension ${number}` },
      });
    const responses = await Promise.all(
      Array.from({ length: 6 }, (_, i) => create(String(800 + i))),
    );
    expect(responses.filter((r) => r.status === 201)).toHaveLength(5);
    expect(responses.filter((r) => r.status === 409)).toHaveLength(1);
    const list = await json<PublicApiOutputs["extensions"]["list"]>(
      request("pbx", "/api/v1/extensions", { token: admin.token }),
    );
    await request("pbx", `/api/v1/extensions/${list[0]!.id}`, {
      token: admin.token,
      method: "PATCH",
      data: { enabled: false },
    });
    expect(await status(create("900"))).toBe(409);
    expect(
      await status(
        request("billing", "/api/v1/billing/subscriptions", {
          token: admin.token,
          data: { requestId: randomUUID(), product: "extension", quantity: 1 },
        }),
      ),
    ).toBe(200);
    expect(await status(create("900"))).toBe(201);
    expect(await status(create("901"))).toBe(409);
  });

  test("invoice authentication is returned only by payment and purchase responses and settles once", async () => {
    const admin = await signup("invoice-authentication@example.test");
    const method = await registerTestCard(admin.token);
    const id = randomUUID();
    expect(
      await status(
        rpc("billing", "createInvoice", {
          businessId: admin.actor.businessId,
          requestId: id,
          kind: "purchase",
          items: [{ description: "Authentication test", amountCents: "100" }],
        }),
      ),
    ).toBe(200);
    stripe.actionMethods.add(method.id);
    try {
      const response = await request("billing", `/api/v1/billing/invoices/${id}/pay`, {
        token: admin.token,
        data: {},
      });
      const result = await response.json();
      expect(response.status).toBe(200);
      expect(result).toMatchObject({
        attempts: [{ status: "requires_action" }],
        nextAction: {
          type: "authenticate",
          clientSecret: "pi_secret_test",
          paymentMethodId: method.id,
          publishableKey: "pk_integration_only",
        },
      });
      const read = await request("billing", `/api/v1/billing/invoices/${id}`, {
        token: admin.token,
      });
      expect(await read.json()).not.toHaveProperty("nextAction");
      expect(
        await status(
          request("billing", `/api/v1/billing/invoices/${id}/pay`, {
            token: (await signup("foreign-auth@example.test")).token,
            data: {},
          }),
        ),
      ).toBe(404);
      const [attempt] =
        await sql`SELECT payment_intent_id FROM billing.payment_attempts WHERE invoice_id=${id}`;
      const payment = stripe.payments.get(attempt!.payment_intent_id)!;
      const before = stripe.charged.size;
      await withPage(async (page) => {
        await page.route(`${origin}/config.json`, (route) =>
          route.fulfill({ json: { stripeJsUrl: `${origin}/test-stripe.js` } }),
        );
        await page.route(`${origin}/test-stripe.js`, (route) =>
          route.fulfill({
            contentType: "text/javascript",
            body: "window.Stripe = key => ({ confirmCardPayment: (secret, data) => window.authenticateInvoice(key, secret, data) });",
          }),
        );
        await page.exposeFunction(
          "authenticateInvoice",
          (key: string, secret: string, data: { payment_method: string }) => {
            expect(key).toBe("pk_integration_only");
            expect(secret).toBe("pi_secret_test");
            expect(data.payment_method).toBe(method.id);
            payment.status = "succeeded";
            payment.amount_received = payment.amount;
            stripe.charged.add(payment.id);
            return {};
          },
        );
        await page.goto(`${origin}/login`);
        await page.getByTestId("login-email").fill("invoice-authentication@example.test");
        await page.getByTestId("login-password").fill("a-secure-test-password");
        await page.getByTestId("login-submit").click();
        await page.getByRole("heading", { name: "Dashboard", exact: true }).waitFor();
        await page.goto(`${origin}/billing/invoices/${id}`);
        await page.getByRole("button", { name: "Pay $1.00 with saved card", exact: true }).click();
        await eventually(async () => {
          const response = await request("billing", `/api/v1/billing/invoices/${id}`, {
            token: admin.token,
          });
          const detail = (await response.json()) as PublicApiOutputs["invoices"]["get"];
          expect(detail.invoice.status).toBe("paid");
        });
      });
      const settled = await request("billing", `/api/v1/billing/invoices/${id}/pay`, {
        token: admin.token,
        data: {},
      });
      expect(await settled.json()).not.toHaveProperty("nextAction");
      expect(stripe.charged.size).toBe(before + 1);
      expect(
        await sql`SELECT id FROM billing.payment_attempts WHERE invoice_id=${id}`,
      ).toHaveLength(1);
      const purchaseId = randomUUID();
      const purchase = await request("billing", "/api/v1/billing/subscriptions", {
        token: admin.token,
        data: { requestId: purchaseId, product: "plan" },
      });
      expect(await purchase.json()).toMatchObject({
        billing: {
          nextAction: {
            type: "authenticate",
            clientSecret: "pi_secret_test",
            paymentMethodId: method.id,
          },
        },
      });
      const internal = await rpc("billing", "resumeSubscription", {
        businessId: admin.actor.businessId,
        purchaseId,
      });
      const resumed = (await internal.json()) as {
        json: PublicApiOutputs["subscriptions"]["purchase"];
      };
      expect(resumed.json.billing).not.toHaveProperty("nextAction");
      await sql`UPDATE billing.subscription_items SET period_end = now() - interval '1 second' WHERE id = ${purchaseId}`;
      expect(
        await status(
          request("billing", `/api/v1/billing/invoices/${purchaseId}/pay`, {
            token: admin.token,
            data: {},
          }),
        ),
      ).toBe(409);
    } finally {
      stripe.actionMethods.delete(method.id);
    }
  });
  test("invoices collect once, reconcile lost results, retry declines, and carry small balances", async () => {
    expect(await status(request("billing", "/api/v1/billing/invoices"))).toBe(401);
    const admin = await signup("invoices@example.test");
    const method = await registerTestCard(admin.token);
    const createInvoice = (input: unknown, token = internalToken) =>
      rpc("billing", "createInvoice", input, token);
    const create = async (
      amountCents: string,
      requestId: string = randomUUID(),
      kind: "purchase" | "renewal" = "purchase",
    ) => {
      const response = await createInvoice({
        businessId: admin.actor.businessId,
        requestId,
        kind,
        items: [{ description: "Test charge", amountCents }],
      });
      expect(response.status).toBe(200);
      return ((await response.json()) as { json: PublicApiOutputs["invoices"]["get"] }).json;
    };
    const pay = (id: string, token = admin.token) =>
      request("billing", `/api/v1/billing/invoices/${id}/pay`, {
        token,
        data: {},
      });
    const first = await create("100.9");
    const [storedPeriod] =
      await sql`SELECT period_start, period_end FROM billing.invoices WHERE id = ${first.invoice.id}`;
    expect(first.invoice).toMatchObject({
      amountCents: "100",
      exactAmountCents: "100.9",
      status: "open",
      periodStart: new Date(storedPeriod!.period_start).toISOString(),
      periodEnd: new Date(storedPeriod!.period_end).toISOString(),
    });
    expect((await create("100.9", first.invoice.id)).invoice.id).toBe(first.invoice.id);
    expect(
      await status(
        createInvoice({
          businessId: admin.actor.businessId,
          requestId: first.invoice.id,
          items: [{ description: "Changed", amountCents: "200" }],
        }),
      ),
    ).toBe(409);
    expect(
      await status(
        createInvoice(
          {
            businessId: admin.actor.businessId,
            requestId: randomUUID(),
            items: [{ description: "Unauthorized", amountCents: "100" }],
          },
          "wrong-token",
        ),
      ),
    ).toBe(401);
    const paid = await Promise.all([pay(first.invoice.id), pay(first.invoice.id)]);
    for (const response of paid) {
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        invoice: { status: "paid" },
        attempts: [{ status: "succeeded" }],
      });
    }
    const charges = stripe.charged.size;
    expect(await status(pay(first.invoice.id))).toBe(200);
    expect(stripe.charged.size).toBe(charges);
    expect(
      await sql`SELECT id FROM billing.payment_attempts WHERE invoice_id = ${first.invoice.id}`,
    ).toHaveLength(1);

    const lost = await create("200");
    stripe.faults.dropConfirmationResponses = true;
    try {
      expect(await status(pay(lost.invoice.id))).toBe(502);
    } finally {
      stripe.faults.dropConfirmationResponses = false;
    }
    const chargedAfterLoss = stripe.charged.size;
    const billingProcess = required(running, "billing");
    billingProcess.kill("SIGTERM");
    await once(billingProcess, "exit");
    await startService("billing");
    expect(await json(pay(lost.invoice.id))).toMatchObject({
      invoice: { status: "paid" },
    });
    expect(stripe.charged.size).toBe(chargedAfterLoss);
    expect(
      await sql`SELECT id FROM billing.payment_attempts WHERE invoice_id = ${lost.invoice.id}`,
    ).toHaveLength(1);

    const declined = await create("300");
    stripe.declinedMethods.add(method.id);
    try {
      expect(await json(pay(declined.invoice.id))).toMatchObject({
        invoice: { status: "open" },
        attempts: [{ status: "failed" }],
      });
    } finally {
      stripe.declinedMethods.delete(method.id);
    }
    const retried = await pay(declined.invoice.id);
    expect(await retried.json()).toMatchObject({
      invoice: { status: "paid" },
      attempts: [{ status: "succeeded" }, { status: "failed" }],
    });

    const processing = await create("400");
    stripe.processingMethods.add(method.id);
    try {
      expect(await json(pay(processing.invoice.id))).toMatchObject({
        invoice: { status: "open" },
        attempts: [{ status: "pending" }],
      });
      const count = stripe.payments.size;
      expect(await status(pay(processing.invoice.id))).toBe(200);
      expect(stripe.payments.size).toBe(count);
      const [attempt] =
        await sql`SELECT payment_intent_id FROM billing.payment_attempts WHERE invoice_id = ${processing.invoice.id}`;
      const payment = stripe.payments.get(attempt?.payment_intent_id as string);
      expect(payment).toBeDefined();
      if (!payment) throw new Error("Expected processing payment");
      payment.status = "succeeded";
      payment.amount_received = payment.amount;
      stripe.charged.add(payment.id);
      expect(await json(pay(processing.invoice.id))).toMatchObject({
        invoice: { status: "paid" },
      });
    } finally {
      stripe.processingMethods.delete(method.id);
    }

    const small = await create("49.9");
    expect(small.invoice.status).toBe("deferred");
    const beforeSmall = stripe.charged.size;
    expect(await json(pay(small.invoice.id))).toMatchObject({
      invoice: { status: "deferred" },
      attempts: [],
    });
    expect(stripe.charged.size).toBe(beforeSmall);
    const purchase = await create("100");
    expect(purchase.items).toHaveLength(1);
    expect(await status(pay(purchase.invoice.id))).toBe(200);
    const next = await create("0.2", randomUUID(), "renewal");
    expect(next.invoice).toMatchObject({
      exactAmountCents: "50.1",
      amountCents: "50",
      status: "open",
    });
    expect(next.items).toContainEqual(
      expect.objectContaining({ sourceInvoiceId: small.invoice.id, amountCents: "49.9" }),
    );
    const moved = await request("billing", `/api/v1/billing/invoices/${small.invoice.id}`, {
      token: admin.token,
    });
    expect(await moved.json()).toMatchObject({
      invoice: { status: "carried_forward", carriedToInvoiceId: next.invoice.id },
    });
    expect(await status(pay(next.invoice.id))).toBe(200);

    const other = await signup("other-invoices@example.test");
    expect(await status(pay(first.invoice.id, other.token))).toBe(404);
    expect(
      await status(
        request("billing", `/api/v1/billing/invoices/${first.invoice.id}`, {
          token: other.token,
        }),
      ),
    ).toBe(404);
    const page = await request("billing", "/api/v1/billing/invoices?limit=1", {
      token: admin.token,
    });
    expect(page.status).toBe(200);
    const listed = (await page.json()) as PublicApiOutputs["invoices"]["list"];
    expect(listed).toMatchObject({ items: [expect.anything()], nextOffset: 1 });
    const invoice = listed.items[0]!;
    const [period] =
      await sql`SELECT period_start, period_end FROM billing.invoices WHERE id = ${invoice.id}`;
    const expectedPeriod = {
      periodStart: new Date(period!.period_start).toISOString(),
      periodEnd: new Date(period!.period_end).toISOString(),
    };
    expect(invoice).toMatchObject(expectedPeriod);
    const detail = await request("billing", `/api/v1/billing/invoices/${invoice.id}`, {
      token: admin.token,
    });
    expect(detail.status).toBe(200);
    expect(await detail.json()).toMatchObject({ invoice: expectedPeriod });
  });

  test("subscription purchases prorate, activate after collection, and stop renewal without losing coverage", async () => {
    const pendingAccount = await signup("pending-subscriptions@example.test", false);
    expect(
      await status(
        request("billing", "/api/v1/billing/setup-intents", {
          token: pendingAccount.token,
          data: {},
        }),
      ),
    ).toBe(200);
    expect(
      await status(
        request("billing", "/api/v1/billing/subscriptions", {
          token: pendingAccount.token,
          data: { requestId: randomUUID(), product: "plan" },
        }),
      ),
    ).toBe(402);
    const admin = await signup("subscriptions@example.test");
    const purchase = (product: string, requestId: string = randomUUID(), quantity = 1) =>
      request("billing", "/api/v1/billing/subscriptions", {
        token: admin.token,
        data: { product, requestId, quantity },
      });
    const method = await registerTestCard(admin.token);
    expect(await status(purchase("extension"))).toBe(409);
    const planId = randomUUID();
    stripe.declinedMethods.add(method.id);
    let pending: PublicApiOutputs["subscriptions"]["purchase"];
    try {
      const response = await purchase("plan", planId);
      expect(response.status).toBe(200);
      pending = (await response.json()) as typeof pending;
      expect(pending).toMatchObject({
        subscription: { status: "pending_payment", includedExtensions: 5, includedUsMinutes: 250 },
        billing: { invoice: { status: "open" } },
      });
      expect(await status(purchase("plan"))).toBe(409);
      expect(await status(purchase("international_calling"))).toBe(409);
    } finally {
      stripe.declinedMethods.delete(method.id);
    }
    const pay = await request("billing", `/api/v1/billing/invoices/${planId}/pay`, {
      token: admin.token,
      data: {},
    });
    expect(pay.status).toBe(200);
    const beforeReplay = stripe.charged.size;
    const replay = await purchase("plan", planId);
    expect(replay.status).toBe(200);
    const plan = (await replay.json()) as PublicApiOutputs["subscriptions"]["purchase"];
    expect(plan.subscription).toMatchObject({
      status: "active",
      unitPrice: "8.99",
      invoiceStatus: "paid",
    });
    expect(stripe.charged.size).toBe(beforeReplay);
    const extId = randomUUID();
    const extra = await purchase("extension", extId, 3);
    expect(extra.status).toBe(200);
    const extension = (await extra.json()) as typeof plan;
    expect(extension.subscription).toMatchObject({
      quantity: 3,
      unitPrice: "1.99",
      periodEnd: plan.subscription.periodEnd,
    });
    expect(extension.billing.items).toContainEqual(expect.objectContaining({ sourceRef: extId }));
    expect(await status(purchase("extension", extId, 2))).toBe(409);
    expect(await status(purchase("local_number"))).toBe(400);
    const numberId = randomUUID();
    const number = await rpc("billing", "purchaseSubscription", {
      businessId: admin.actor.businessId,
      requestId: numberId,
      product: "local_number",
      resourceRef: "+16315550100",
    });
    expect(number.status).toBe(200);
    const update = (id: string, renew: boolean, token = admin.token) =>
      request("billing", `/api/v1/billing/subscriptions/${id}`, {
        method: "PATCH",
        token,
        data: { renew },
      });
    expect(await status(update(numberId, false))).toBe(409);
    const chargeCount = stripe.charged.size;
    const stopped = await update(extId, false);
    expect(stopped.status).toBe(200);
    expect(await stopped.json()).toMatchObject({
      status: "cancel_scheduled",
      periodEnd: plan.subscription.periodEnd,
      renew: false,
    });
    expect(stripe.charged.size).toBe(chargeCount);
    expect(await status(update(planId, false))).toBe(200);
    expect(await status(purchase("international_calling"))).toBe(409);
    expect(await status(update(extId, true))).toBe(409);
    expect(await status(update(planId, true))).toBe(200);
    expect(await status(update(extId, true))).toBe(200);
    // Paid add-ons reach the call-time decision through Billing's account event.
    const authorize = async (international: boolean) =>
      (
        await request("telephony", "/internal/calls/authorize", {
          headers: { authorization: `Bearer ${internalToken}` },
          data: { businessId: admin.actor.businessId, external: true, international },
        })
      ).json();
    await eventually(async () =>
      expect(await authorize(true)).toEqual({
        allowed: false,
        reason: "international_not_enabled",
      }),
    );
    expect(await status(purchase("international_calling"))).toBe(200);
    await eventually(async () =>
      expect(await authorize(true)).toEqual({ allowed: true, reason: "permitted" }),
    );
    const other = await signup("other-subscriptions@example.test");
    expect(await status(update(planId, false, other.token))).toBe(404);
    const expiredId = randomUUID();
    stripe.declinedMethods.add(method.id);
    try {
      expect(await status(purchase("call_recording", expiredId))).toBe(200);
    } finally {
      stripe.declinedMethods.delete(method.id);
    }
    await sql`UPDATE billing.subscription_items SET period_end = now() - interval '1 second' WHERE id = ${expiredId}`;
    expect(
      await status(
        request("billing", `/api/v1/billing/invoices/${expiredId}/pay`, {
          token: admin.token,
          data: {},
        }),
      ),
    ).toBe(409);
    const list = await request("billing", "/api/v1/billing/subscriptions", { token: admin.token });
    expect(list.status).toBe(200);
    const items = (await list.json()) as PublicApiOutputs["subscriptions"]["list"];
    expect(items.items.find((item) => item.id === expiredId)?.status).toBe("ended");
  });

  test("number purchases collect through Billing and activate only after provider routing", async () => {
    const admin = await signup("number-purchases@example.test");
    const purchase = (
      availableDidId: string,
      requestId: string = randomUUID(),
      token = admin.token,
    ) => request("provisioning", "/api/v1/numbers", { token, data: { requestId, availableDidId } });
    expect(
      await status(
        request("provisioning", "/api/v1/numbers", {
          data: { requestId: randomUUID(), availableDidId: "offer-local" },
        }),
      ),
    ).toBe(401);
    const method = await registerTestCard(admin.token);
    expect(
      await status(
        request("billing", "/api/v1/billing/subscriptions", {
          token: admin.token,
          data: { requestId: randomUUID(), product: "plan" },
        }),
      ),
    ).toBe(200);
    const before = stripe.charged.size;
    expect(await status(purchase("offer-national"))).toBe(400);
    didww.flags.trunkAvailable = false;
    try {
      expect(await status(purchase("offer-local"))).toBe(502);
    } finally {
      didww.flags.trunkAvailable = true;
    }
    expect(stripe.charged.size).toBe(before);
    expect(didww.orderPosts).toBe(0);
    const id = randomUUID();
    stripe.declinedMethods.add(method.id);
    try {
      const response = await purchase("offer-local", id);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        status: "pending_payment",
        billingInvoiceId: id,
        phoneNumber: null,
      });
      expect(didww.orderPosts).toBe(0);
    } finally {
      stripe.declinedMethods.delete(method.id);
    }
    const responses = await Promise.all([purchase("offer-local", id), purchase("offer-local", id)]);
    for (const response of responses) expect(response.status).toBe(200);
    const read = (orderId: string, token = admin.token) =>
      request("provisioning", `/api/v1/numbers/orders/${orderId}`, { token });
    const active = await read(id);
    expect(active.status).toBe(200);
    expect(await active.json()).toMatchObject({
      status: "active",
      kind: "local",
      number: "+16315550123",
      phoneNumber: { number: "+16315550123", status: "active" },
    });
    expect(didww.orderPosts).toBe(1);
    expect(stripe.charged.size).toBe(before + 1);
    expect(await status(purchase("offer-local", id))).toBe(200);
    expect(didww.orderPosts).toBe(1);
    expect(await status(purchase("offer-second", id))).toBe(409);
    const owned = await request("provisioning", "/api/v1/numbers", { token: admin.token });
    expect(await owned.json()).toMatchObject({ items: [{ number: "+16315550123" }] });
    const other = await signup("other-number-purchases@example.test");
    expect(await status(read(id, other.token))).toBe(404);
    expect(await status(purchase("offer-local", id, other.token))).toBe(404);
    const routedId = randomUUID();
    didww.flags.failRouting = true;
    try {
      expect(await status(purchase("offer-second", routedId))).toBe(502);
    } finally {
      didww.flags.failRouting = false;
    }
    expect(await json(read(routedId))).toMatchObject({
      status: "processing",
      phoneNumber: null,
    });
    const postsAfterRouting = didww.orderPosts;
    expect(await json(purchase("offer-second", routedId))).toMatchObject({
      status: "active",
    });
    expect(didww.orderPosts).toBe(postsAfterRouting);
    const unknownId = randomUUID();
    didww.flags.dropOrderResponse = true;
    try {
      expect(await json(purchase("offer-third", unknownId))).toMatchObject({
        status: "submitting",
        phoneNumber: null,
      });
    } finally {
      didww.flags.dropOrderResponse = false;
    }
    const unknownPosts = didww.orderPosts;
    const charges = stripe.charged.size;
    expect(await json(purchase("offer-third", unknownId))).toMatchObject({
      status: "submitting",
    });
    expect(didww.orderPosts).toBe(unknownPosts);
    expect(stripe.charged.size).toBe(charges);
    await eventually(async () => {
      expect(await json(read(unknownId))).toMatchObject({
        status: "active",
        phoneNumber: { number: "+16315550125" },
      });
    });
    expect(didww.orderPosts).toBe(unknownPosts);
    expect(stripe.charged.size).toBe(charges);
    didww.offers.set("offer-pending", { number: "16315550126", group: "local" });
    const pendingId = randomUUID();
    didww.flags.pending = true;
    try {
      expect(await json(purchase("offer-pending", pendingId))).toMatchObject({
        status: "processing",
        phoneNumber: null,
      });
    } finally {
      didww.flags.pending = false;
    }
    const pendingOrder = [...didww.orders.values()].find((order) => order.reference === pendingId);
    if (!pendingOrder) throw new Error("Expected pending provider order");
    didww.complete(pendingOrder.id);
    const pendingPosts = didww.orderPosts;
    expect(await json(purchase("offer-pending", pendingId))).toMatchObject({
      status: "active",
    });
    expect(didww.orderPosts).toBe(pendingPosts);
    didww.offers.set("offer-rejected", { number: "16315550127", group: "local" });
    const rejectedId = randomUUID();
    didww.flags.rejectOrders = true;
    try {
      expect(await json(purchase("offer-rejected", rejectedId))).toMatchObject({
        status: "provider_failed",
        phoneNumber: null,
      });
    } finally {
      didww.flags.rejectOrders = false;
    }
    const rejectedPosts = didww.orderPosts;
    await eventually(async () => {
      expect(await json(read(rejectedId))).toMatchObject({ status: "compensated" });
    });
    expect(await json(purchase("offer-rejected", rejectedId))).toMatchObject({
      status: "compensated",
    });
    expect(didww.orderPosts).toBe(rejectedPosts);
    const refunds = [...stripe.refunds.values()].filter(
      (refund) => refund.metadata.purchaseId === rejectedId,
    );
    expect(refunds).toHaveLength(1);
    const original = await request("billing", `/api/v1/billing/invoices/${rejectedId}`, {
      token: admin.token,
    });
    const invoice = (await original.json()) as PublicApiOutputs["invoices"]["get"];
    expect(invoice.invoice).toMatchObject({
      status: "paid",
      creditedAmountCents: String(refunds[0]!.amount),
      collectionBlocked: false,
    });
    expect(refunds[0]!.amount).toBe(Number(invoice.items[0]!.amountCents));
    await purchase("offer-rejected", rejectedId);
    expect(
      [...stripe.refunds.values()].filter((refund) => refund.metadata.purchaseId === rejectedId),
    ).toHaveLength(1);
  });

  test("number compensation preserves carried balances and reconciles lost refunds", async () => {
    const admin = await signup("number-compensation@example.test");
    const businessId = admin.actor.businessId;
    await registerTestCard(admin.token);
    let renewals = 0;
    const create = async (amountCents: string, kind: "purchase" | "renewal" = "renewal") => {
      const id = randomUUID();
      expect(
        await status(
          rpc("billing", "createInvoice", {
            businessId,
            requestId: id,
            kind,
            periodStart: new Date(Date.now() - ++renewals * 60_000).toISOString(),
            items: [{ description: "Test charge", amountCents, sourceRef: id }],
          }),
        ),
      ).toBe(200);
      return id;
    };
    const numberPurchase = async (amountCents: string) => {
      const id = await create(amountCents, "purchase");
      await sql`INSERT INTO billing.subscription_items
        (id, business_id, product, resource_ref, quantity, unit_price, initial_invoice_id, effective_at, period_start, period_end)
        VALUES (${id}, ${businessId}, 'local_number', ${id}, 1, '2.29', ${id}, now(), now(), now() + interval '1 day')`;
      return id;
    };
    const compensate = (purchaseId: string) =>
      rpc("billing", "compensateNumberPurchase", { businessId, purchaseId });
    const read = async (id: string) =>
      await json<PublicApiOutputs["invoices"]["get"]>(
        request("billing", `/api/v1/billing/invoices/${id}`, { token: admin.token }),
      );
    const pay = (id: string) =>
      request("billing", `/api/v1/billing/invoices/${id}/pay`, { token: admin.token, data: {} });
    const small = await numberPurchase("30");
    const combined = await create("200.9");
    expect(await status(pay(combined))).toBe(200);
    stripe.faults.dropRefundResponses = true;
    try {
      expect(await status(compensate(small))).toBe(502);
    } finally {
      stripe.faults.dropRefundResponses = false;
    }
    expect((await read(combined)).invoice.collectionBlocked).toBe(true);
    const retried = await Promise.all([compensate(small), compensate(small)]);
    for (const response of retried)
      expect(await response.json()).toMatchObject({ json: { status: "completed" } });
    expect(
      [...stripe.refunds.values()].filter((refund) => refund.metadata.purchaseId === small),
    ).toMatchObject([{ amount: 30 }]);
    expect((await read(combined)).invoice).toMatchObject({
      status: "paid",
      amountCents: "230",
      exactAmountCents: "230.9",
      creditedAmountCents: "30",
      collectionBlocked: false,
    });
    expect((await read(small)).invoice).toMatchObject({
      status: "carried_forward",
      creditedAmountCents: "30",
    });
    const [retired] =
      await sql`SELECT renew, retired_at FROM billing.subscription_items WHERE id = ${small}`;
    expect(retired?.renew).toBe(false);
    expect(retired?.retired_at).toBeTruthy();

    const unpaid = await numberPurchase("30");
    const unpaidCombined = await create("100.7");
    expect(await status(compensate(unpaid))).toBe(200);
    expect((await read(unpaidCombined)).invoice).toMatchObject({
      status: "open",
      creditedAmountCents: "30",
      amountCents: "130",
    });
    const before = stripe.charged.size;
    expect(await status(pay(unpaidCombined))).toBe(200);
    expect(stripe.charged.size).toBe(before + 1);
    const [attempt] =
      await sql`SELECT amount_cents FROM billing.payment_attempts WHERE invoice_id = ${unpaidCombined}`;
    expect(attempt?.amount_cents).toBe("100");

    const deferred = await numberPurchase("20");
    expect(await status(compensate(deferred))).toBe(200);
    expect((await read(deferred)).invoice).toMatchObject({
      status: "credited",
      creditedAmountCents: "20",
    });
    const next = await create("100");
    expect((await read(next)).invoice.amountCents).toBe("100");
    expect(await status(pay(next))).toBe(200);

    const processing = await numberPurchase("100");
    const currentMethod = await registerTestCard(admin.token);
    stripe.processingMethods.add(currentMethod.id);
    try {
      expect(await status(pay(processing))).toBe(200);
    } finally {
      stripe.processingMethods.delete(currentMethod.id);
    }
    expect(await json(compensate(processing))).toMatchObject({
      json: { status: "pending" },
    });
    expect((await read(processing)).invoice.collectionBlocked).toBe(true);
    const [paymentRow] =
      await sql`SELECT payment_intent_id FROM billing.payment_attempts WHERE invoice_id = ${processing}`;
    const payment = stripe.payments.get(paymentRow!.payment_intent_id);
    if (!payment) throw new Error("Expected processing payment");
    payment.status = "succeeded";
    payment.amount_received = payment.amount;
    stripe.charged.add(payment.id);
    expect(await json(compensate(processing))).toMatchObject({
      json: { status: "completed" },
    });
    expect(
      [...stripe.refunds.values()].filter((refund) => refund.metadata.purchaseId === processing),
    ).toMatchObject([{ amount: 100 }]);

    const unconfirmed = await numberPurchase("100");
    await sql`INSERT INTO billing.payment_attempts (invoice_id, sequence, amount_cents, customer_id, payment_method_id)
      VALUES (${unconfirmed}, 1, '100', ${currentMethod.customer}, ${currentMethod.id})`;
    const chargeCount = stripe.charged.size;
    expect(await json(compensate(unconfirmed))).toMatchObject({
      json: { status: "completed" },
    });
    expect((await read(unconfirmed)).invoice.status).toBe("credited");
    expect(await status(pay(unconfirmed))).toBe(200);
    expect(stripe.charged.size).toBe(chargeCount);
    const [canceledAttempt] =
      await sql`SELECT payment_intent_id, status FROM billing.payment_attempts WHERE invoice_id = ${unconfirmed}`;
    expect(canceledAttempt?.status).toBe("failed");
    expect(stripe.payments.get(canceledAttempt!.payment_intent_id)?.status).toBe("canceled");

    const firstCredit = await numberPurchase("10");
    const secondCredit = await numberPurchase("20");
    const shared = await create("200");
    expect(await status(pay(shared))).toBe(200);
    for (const response of await Promise.all([compensate(firstCredit), compensate(secondCredit)]))
      expect(await response.json()).toMatchObject({ json: { status: "completed" } });
    expect((await read(shared)).invoice).toMatchObject({
      status: "paid",
      amountCents: "230",
      creditedAmountCents: "30",
      collectionBlocked: false,
    });
    const noPurchase = randomUUID();
    expect(await status(compensate(noPurchase))).toBe(200);
    expect(
      await status(
        rpc("billing", "purchaseSubscription", {
          businessId,
          requestId: noPurchase,
          product: "local_number",
          quantity: 1,
          resourceRef: "+16315550129",
        }),
      ),
    ).toBe(409);
  });

  test("number recovery survives restarts and retains ambiguous provider submissions", async () => {
    const admin = await signup("number-recovery@example.test");
    const method = await registerTestCard(admin.token);
    expect(
      await status(
        request("billing", "/api/v1/billing/subscriptions", {
          token: admin.token,
          data: { requestId: randomUUID(), product: "plan" },
        }),
      ),
    ).toBe(200);
    const purchase = (id: string, availableDidId: string) =>
      request("provisioning", "/api/v1/numbers", {
        token: admin.token,
        data: { requestId: id, availableDidId },
      });
    const read = (id: string) =>
      request("provisioning", `/api/v1/numbers/orders/${id}`, { token: admin.token });
    didww.offers.set("offer-restart", { number: "16315550201", group: "local" });
    const restartedId = randomUUID();
    didww.flags.failRouting = true;
    try {
      expect(await status(purchase(restartedId, "offer-restart"))).toBe(502);
    } finally {
      didww.flags.failRouting = false;
    }
    const provisioningProcess = required(running, "provisioning");
    provisioningProcess.kill("SIGTERM");
    await once(provisioningProcess, "exit");
    await startService("provisioning");
    await eventually(async () => {
      expect(await json(read(restartedId))).toMatchObject({ status: "active" });
    });

    didww.offers.set("offer-canceled", { number: "16315550202", group: "local" });
    const canceledId = randomUUID();
    didww.flags.pending = true;
    try {
      expect(await status(purchase(canceledId, "offer-canceled"))).toBe(200);
    } finally {
      didww.flags.pending = false;
    }
    const providerOrder = [...didww.orders.values()].find(
      (order) => order.reference === canceledId,
    );
    if (!providerOrder) throw new Error("Expected provider order");
    providerOrder.status = "canceled";
    await eventually(async () => {
      expect(await json(read(canceledId))).toMatchObject({ status: "compensated" });
    });
    expect(
      [...stripe.refunds.values()].filter((refund) => refund.metadata.purchaseId === canceledId),
    ).toHaveLength(1);

    didww.offers.set("offer-ambiguous", { number: "16315550203", group: "local" });
    const ambiguousId = randomUUID();
    didww.flags.dropBeforeOrder = true;
    try {
      expect(await status(purchase(ambiguousId, "offer-ambiguous"))).toBe(200);
    } finally {
      didww.flags.dropBeforeOrder = false;
    }
    const posts = didww.orderPosts;
    await sql`UPDATE provisioning.number_orders SET created_at = now() - interval '31 minutes', next_attempt_at = now() WHERE id = ${ambiguousId}`;
    await eventually(async () => {
      expect(await json(read(ambiguousId))).toMatchObject({ status: "needs_review" });
    });
    expect(didww.orderPosts).toBe(posts);
    expect(
      [...stripe.refunds.values()].filter((refund) => refund.metadata.purchaseId === ambiguousId),
    ).toHaveLength(0);
    const [ambiguous] =
      await sql`SELECT closed_at FROM provisioning.number_orders WHERE id = ${ambiguousId}`;
    expect(ambiguous?.closed_at).toBeNull();

    didww.offers.set("offer-expired", { number: "16315550204", group: "local" });
    const expiredId = randomUUID();
    stripe.declinedMethods.add(method.id);
    try {
      expect(await status(purchase(expiredId, "offer-expired"))).toBe(200);
    } finally {
      stripe.declinedMethods.delete(method.id);
    }
    const charged = stripe.charged.size;
    await sql`UPDATE provisioning.number_orders SET created_at = now() - interval '16 minutes', next_attempt_at = now() WHERE id = ${expiredId}`;
    await eventually(async () => {
      expect(await json(read(expiredId))).toMatchObject({ status: "compensated" });
    });
    expect(stripe.charged.size).toBe(charged);
    expect(didww.orderPosts).toBe(posts);
  }, 60_000);

  test("usage rating shares included seconds across concurrent legs and projects exact call charges", async () => {
    const admin = await signup("usage-rating@example.test");
    await registerTestCard(admin.token);
    const planId = randomUUID();
    expect(
      await status(
        request("billing", "/api/v1/billing/subscriptions", {
          token: admin.token,
          data: { requestId: planId, product: "plan" },
        }),
      ),
    ).toBe(200);
    // Use a small purchased allowance to exercise its exact exhaustion without long fixtures.
    await sql`UPDATE billing.subscription_items SET included_us_minutes = 1 WHERE id = ${planId}`;
    const buyNumber = async (product: string, resourceRef: string) => {
      const requestId = randomUUID();
      const purchase = await rpc("billing", "purchaseSubscription", {
        businessId: admin.actor.businessId,
        requestId,
        product,
        quantity: 1,
        resourceRef,
      });
      expect(purchase.status).toBe(200);
      return rpc("billing", "activateNumberSubscription", {
        businessId: admin.actor.businessId,
        subscriptionId: requestId,
        number: resourceRef,
      });
    };
    expect(await status(buyNumber("toll_free_number", "+18005550901"))).toBe(200);
    expect(await status(buyNumber("local_number", "+16315550901"))).toBe(200);
    const { entry, env } = required(commands, "billing");
    const replicaPort = await freePort();
    const replica = spawn(process.execPath, [entry], {
      env: { ...env, PORT: String(replicaPort) },
      stdio: ["ignore", "pipe", "pipe"],
    });
    processes.push(replica);
    replica.stderr?.on("data", (chunk) => logs.push(`billing-replica: ${chunk}`));
    await eventually(async () =>
      expect(await status(fetch(`http://127.0.0.1:${replicaPort}/readyz`))).toBe(200),
    );
    const end = Math.ceil(Date.now() / 1000) + 1;
    const inputs = [
      {
        destination: "+12015550901",
        seconds: 31,
        vendor: "us",
        external: true,
        direction: "outgoing",
        did: undefined,
      },
      {
        destination: "+12015550902",
        seconds: 31,
        vendor: "us",
        external: true,
        direction: "outgoing",
        did: undefined,
      },
      {
        destination: "+12045550901",
        seconds: 60,
        vendor: "intl",
        external: true,
        direction: "outgoing",
        did: undefined,
      },
      {
        destination: "101",
        seconds: 61,
        vendor: "",
        external: false,
        direction: "incoming",
        did: "+18005550901",
      },
      {
        destination: "102",
        seconds: 61,
        vendor: "",
        external: false,
        direction: "incoming",
        did: "+16315550901",
      },
      {
        destination: "+84912345678",
        seconds: 60,
        vendor: "intl",
        external: true,
        direction: "outgoing",
        did: undefined,
      },
      {
        destination: "+12045550902",
        seconds: 60,
        vendor: "us",
        external: true,
        direction: "outgoing",
        did: undefined,
      },
      {
        destination: "+84912345679",
        seconds: 0,
        vendor: "intl",
        external: true,
        direction: "outgoing",
        did: undefined,
      },
      {
        destination: "103",
        seconds: 60,
        vendor: "",
        external: false,
        direction: "internal",
        did: undefined,
      },
      {
        destination: "104",
        seconds: 60,
        vendor: "",
        external: false,
        direction: "incoming",
        did: undefined,
      },
    ].map((input) => ({ ...input, legId: randomUUID(), sessionId: randomUUID() }));
    try {
      await Promise.all(
        inputs.flatMap((input) =>
          Array.from({ length: 2 }, async () => {
            expect(
              await status(
                request("telephony", "/internal/freeswitch/cdr", {
                  token: internalToken,
                  data: {
                    variables: {
                      uuid: input.legId,
                      pbx_session_id: input.sessionId,
                      pbx_business_id: admin.actor.businessId,
                      pbx_direction: input.direction,
                      pbx_external: String(input.external),
                      pbx_vendor: input.vendor,
                      pbx_did: input.did,
                      sip_from_user: "101",
                      destination_number: input.destination,
                      start_epoch: String(end - input.seconds - 2),
                      answer_epoch: input.seconds ? String(end - input.seconds) : undefined,
                      end_epoch: String(end),
                      billsec: String(input.seconds),
                    },
                  },
                }),
              ),
            ).toBe(202);
          }),
        ),
      );
      await eventually(async () => {
        const [counts] =
          await sql`SELECT count(*)::int AS total, count(*) FILTER (WHERE rating_status = 'rated')::int AS rated,
          count(*) FILTER (WHERE rating_status = 'needs_review')::int AS review FROM billing.usage_legs WHERE business_id = ${admin.actor.businessId}`;
        expect(counts).toMatchObject({ total: 10, rated: 8, review: 2 });
      });
      const [totals] =
        await sql`SELECT sum(included_seconds)::int AS included, sum(charged_seconds)::int AS charged,
        sum(charge_cents)::text AS cents FROM billing.usage_charges WHERE business_id = ${admin.actor.businessId}`;
      expect(totals).toMatchObject({ included: 60, charged: 138, cents: "11.12" });
      const [period] =
        await sql`SELECT included_seconds, used_seconds FROM billing.usage_periods WHERE business_id = ${admin.actor.businessId}`;
      expect(period).toMatchObject({ included_seconds: 60, used_seconds: 60 });
      const [events] =
        await sql`SELECT count(*)::int AS count FROM billing.outbox WHERE type = 'call.leg.rated' AND payload->'leg'->>'businessId' = ${admin.actor.businessId}`;
      expect(events?.count).toBe(8);
      const summary = await request("billing", "/api/v1/billing/usage", { token: admin.token });
      expect(summary.status).toBe(200);
      expect(await summary.json()).toMatchObject({
        includedSeconds: 60,
        usedSeconds: 60,
        remainingSeconds: 0,
        chargeCents: "11.12",
      });
      const page = await request("billing", "/api/v1/billing/usage/legs?limit=2", {
        token: admin.token,
      });
      expect(page.status).toBe(200);
      expect(await page.json()).toMatchObject({
        items: [expect.anything(), expect.anything()],
        nextOffset: 2,
      });
      await eventually(async () => {
        const history = await json<PublicApiOutputs["calls"]["list"]>(
          request("calls-media", "/api/v1/calls", { token: admin.token }),
        );
        expect(history.items.find((item) => item.sourceLegId === inputs[3]!.legId)).toMatchObject({
          chargeCents: "5.72",
          costCents: "2.541667",
        });
        expect(history.items.find((item) => item.sourceLegId === inputs[4]!.legId)).toMatchObject({
          chargeCents: "0",
        });
        expect(history.items.find((item) => item.sourceLegId === inputs[5]!.legId)).toMatchObject({
          chargeCents: null,
        });
      });
      expect(await status(request("billing", "/api/v1/billing/usage"))).toBe(401);
      const other = await signup("other-usage@example.test");
      expect(
        await json(request("billing", "/api/v1/billing/usage/legs", { token: other.token })),
      ).toMatchObject({ items: [], nextOffset: null });
    } finally {
      const exit = once(replica, "exit");
      replica.kill("SIGTERM");
      await exit;
    }
  }, 60_000);

  test("usage rating recovers across restarts, separates periods, and tolerates event reordering", async () => {
    const admin = await signup("usage-recovery@example.test");
    const businessId = admin.actor.businessId;
    await registerTestCard(admin.token);
    const planId = randomUUID();
    expect(
      await status(
        request("billing", "/api/v1/billing/subscriptions", {
          token: admin.token,
          data: { requestId: planId, product: "plan" },
        }),
      ),
    ).toBe(200);
    const [period] = await sql`SELECT period_start, period_end,
      ((period_start AT TIME ZONE 'America/New_York' - interval '7 days') AT TIME ZONE 'America/New_York') AS previous_start
      FROM billing.subscription_items WHERE id = ${planId}`;
    if (!period) throw new Error("Expected billing period");
    const priorPlan = randomUUID();
    expect(
      await status(
        rpc("billing", "createInvoice", {
          businessId,
          requestId: priorPlan,
          items: [{ description: "Prior coverage fixture", amountCents: "0" }],
        }),
      ),
    ).toBe(200);
    await sql`UPDATE billing.accounts SET signed_up_at = ${period.previous_start} WHERE business_id = ${businessId}`;
    await sql`UPDATE billing.subscription_items SET effective_at = period_start, included_us_minutes = 1 WHERE id = ${planId}`;
    await sql`INSERT INTO billing.subscription_items
      (id, business_id, product, resource_ref, quantity, unit_price, initial_invoice_id, effective_at, period_start, period_end, retired_at, included_us_minutes)
      VALUES (${priorPlan}, ${businessId}, 'plan', 'plan', 1, '9.99', ${priorPlan}, ${period.previous_start}, ${period.previous_start}, ${period.period_start}, ${period.period_start}, 1)`;
    const makeLeg = (endedAt: Date): CallLegEnded => ({
      source: "freeswitch",
      sourceLegId: randomUUID(),
      sessionId: randomUUID(),
      businessId,
      direction: "outgoing",
      caller: "101",
      callee: "+12015550909",
      extensionId: null,
      extensionIds: [],
      did: null,
      external: true,
      vendor: "us",
      startedAt: new Date(endedAt.getTime() - 62_000).toISOString(),
      answeredAt: new Date(endedAt.getTime() - 60_000).toISOString(),
      endedAt: endedAt.toISOString(),
      answeredSeconds: 60,
      outcome: "answered",
    });
    const publish = (
      leg: CallLegEnded,
    ) => sql`INSERT INTO telephony.outbox (id, type, aggregate_id, aggregate_version, payload)
      VALUES (${randomUUID()}, 'call.leg.ended', ${leg.sessionId}, 1, ${sql.json(leg)})`;
    const legs = [
      makeLeg(new Date(new Date(period.period_start).getTime() - 1)),
      makeLeg(new Date(period.period_start)),
    ];
    const billingProcess = required(running, "billing");
    const exited = once(billingProcess, "exit");
    billingProcess.kill("SIGTERM");
    await exited;
    await Promise.all(legs.map(publish));
    await startService("billing");
    await eventually(async () => {
      const periods =
        await sql`SELECT used_seconds, included_seconds FROM billing.usage_periods WHERE business_id = ${businessId} ORDER BY period_start`;
      expect(periods).toEqual([
        { used_seconds: 60, included_seconds: 60 },
        { used_seconds: 60, included_seconds: 60 },
      ]);
    });
    await Promise.all(legs.map(publish));
    await eventually(async () => {
      const [pending] =
        await sql`SELECT count(*)::int AS count FROM telephony.outbox WHERE aggregate_id IN (${legs[0]!.sessionId}, ${legs[1]!.sessionId}) AND NOT published`;
      expect(pending?.count).toBe(0);
    });
    const [rated] =
      await sql`SELECT count(*)::int AS count, sum(included_seconds)::int AS included FROM billing.usage_charges WHERE business_id = ${businessId}`;
    expect(rated).toMatchObject({ count: 2, included: 120 });

    const free = {
      ...makeLeg(new Date()),
      direction: "internal" as const,
      external: false,
      vendor: null,
      callee: "102",
    };
    await sql`INSERT INTO billing.outbox (id, type, aggregate_id, aggregate_version, payload)
      VALUES (${randomUUID()}, 'call.leg.rated', ${free.sessionId}, 1, ${sql.json({ usageId: randomUUID(), leg: free, costCents: "0", chargeCents: "0" })})`;
    await eventually(async () => {
      const history = await json<PublicApiOutputs["calls"]["list"]>(
        request("calls-media", "/api/v1/calls", { token: admin.token }),
      );
      expect(history.items.find((item) => item.sourceLegId === free.sourceLegId)).toMatchObject({
        chargeCents: "0",
        costCents: "0",
      });
    });
    expect(
      await sql`SELECT id FROM billing.usage_legs WHERE source_leg_id = ${free.sourceLegId}`,
    ).toHaveLength(0);
    await publish(free);
    await eventually(async () => {
      const [row] =
        await sql`SELECT rating_status, payload FROM billing.usage_legs WHERE source_leg_id = ${free.sourceLegId}`;
      // A rated leg drops its copy of the event; the rated event carries it on.
      expect(row).toEqual({ rating_status: "rated", payload: null });
    });
    const rows =
      await sql`SELECT charge_cents FROM calls_media.call_legs WHERE source_leg_id = ${free.sourceLegId}`;
    expect(rows).toEqual([{ charge_cents: "0" }]);
  });

  test("usage waits for plan payment and grants included time without rewriting earlier charges", async () => {
    const admin = await signup("usage-plan-payment@example.test");
    const method = await registerTestCard(admin.token);
    const send = async () => {
      const id = randomUUID();
      const end = Math.ceil(Date.now() / 1000) + 1;
      expect(
        await status(
          request("telephony", "/internal/freeswitch/cdr", {
            token: internalToken,
            data: {
              variables: {
                uuid: id,
                pbx_session_id: id,
                pbx_business_id: admin.actor.businessId,
                pbx_direction: "outgoing",
                pbx_external: "true",
                pbx_vendor: "us",
                sip_from_user: "101",
                destination_number: "+12015550908",
                start_epoch: String(end - 62),
                answer_epoch: String(end - 60),
                end_epoch: String(end),
                billsec: "60",
              },
            },
          }),
        ),
      ).toBe(202);
      return id;
    };
    const first = await send();
    await eventually(async () => {
      const [charge] =
        await sql`SELECT charge_cents, included_seconds FROM billing.usage_charges JOIN billing.usage_legs USING (id) WHERE source_leg_id = ${first}`;
      expect(charge).toMatchObject({ charge_cents: "2", included_seconds: 0 });
    });
    const planId = randomUUID();
    stripe.processingMethods.add(method.id);
    try {
      expect(
        await status(
          request("billing", "/api/v1/billing/subscriptions", {
            token: admin.token,
            data: { requestId: planId, product: "plan" },
          }),
        ),
      ).toBe(200);
    } finally {
      stripe.processingMethods.delete(method.id);
    }
    const second = await send();
    await eventually(async () => {
      const [pending] =
        await sql`SELECT rating_status, rating_error FROM billing.usage_legs WHERE source_leg_id = ${second}`;
      expect(pending).toMatchObject({
        rating_status: "pending",
        rating_error: "Waiting for plan payment",
      });
    });
    const [attempt] =
      await sql`SELECT payment_intent_id FROM billing.payment_attempts WHERE invoice_id = ${planId}`;
    const intent = stripe.payments.get(attempt!.payment_intent_id);
    if (!intent) throw new Error("Expected plan payment");
    intent.status = "succeeded";
    intent.amount_received = intent.amount;
    stripe.charged.add(intent.id);
    expect(
      await status(
        request("billing", `/api/v1/billing/invoices/${planId}/pay`, {
          token: admin.token,
          data: {},
        }),
      ),
    ).toBe(200);
    await eventually(async () => {
      const summary = await request("billing", "/api/v1/billing/usage", { token: admin.token });
      expect(await summary.json()).toMatchObject({
        includedSeconds: 15_000,
        usedSeconds: 60,
        remainingSeconds: 14_940,
        chargeCents: "2",
        pendingLegs: 0,
      });
    });
    const [original] =
      await sql`SELECT charge_cents FROM billing.usage_charges JOIN billing.usage_legs USING (id) WHERE source_leg_id = ${first}`;
    expect(original?.charge_cents).toBe("2");
  });

  test("billing cycles invoice recurring items and usage once and retry declined cards after restart", async () => {
    const admin = await signup("billing-cycles@example.test");
    const businessId = admin.actor.businessId;
    const method = await registerTestCard(admin.token);
    const planId = randomUUID();
    const canceledId = randomUUID();
    for (const [requestId, product] of [
      [planId, "plan"],
      [canceledId, "call_recording"],
    ]) {
      expect(
        await status(
          request("billing", "/api/v1/billing/subscriptions", {
            token: admin.token,
            data: { requestId, product },
          }),
        ),
      ).toBe(200);
    }
    expect(
      await status(
        request("billing", `/api/v1/billing/subscriptions/${canceledId}`, {
          token: admin.token,
          method: "PATCH",
          data: { renew: false },
        }),
      ),
    ).toBe(200);
    const usageId = randomUUID();
    stripe.declinedMethods.add(method.id);
    try {
      await sql.begin(async (tx) => {
        const [period] =
          await tx`SELECT period_start AS boundary, ((period_start AT TIME ZONE 'America/New_York' - interval '7 days') AT TIME ZONE 'America/New_York') AS previous_start FROM billing.subscription_items WHERE id = ${planId}`;
        if (!period) throw new Error("Expected billing period");
        await tx`UPDATE billing.accounts SET signed_up_at = ${period.previous_start}, next_billing_at = ${period.boundary} WHERE business_id = ${businessId}`;
        await tx`UPDATE billing.subscription_items SET effective_at = ${period.previous_start}, period_start = ${period.previous_start}, period_end = ${period.boundary} WHERE business_id = ${businessId}`;
        await tx`UPDATE billing.subscription_periods SET period_start = ${period.previous_start}, period_end = ${period.boundary} WHERE subscription_id IN (${planId}, ${canceledId})`;
        await tx`INSERT INTO billing.usage_legs (id, business_id, session_id, source, source_leg_id, direction, callee, external, vendor, ended_at, answered_seconds, outcome, rating_status)
          VALUES (${usageId}, ${businessId}, ${randomUUID()}, 'freeswitch', ${usageId}, 'outgoing', '+12015550911', true, 'us', ${period.boundary}::timestamptz - interval '1 second', 31, 'answered', 'rated')`;
        await tx`INSERT INTO billing.usage_charges (id, business_id, period_start, period_end, kind, billable_seconds, included_seconds, charged_seconds, customer_rate_per_minute, vendor_rate_per_minute, cost_cents, charge_cents)
          VALUES (${usageId}, ${businessId}, ${period.previous_start}, ${period.boundary}, 'us', 36, 24, 12, '0.02', '0.006', '0.31', '0.4')`;
      });
      await eventually(async () => {
        const rows =
          await sql`SELECT i.status, i.total_cents::text AS amount_cents FROM billing.billing_cycles c JOIN billing.invoices i ON i.id = c.invoice_id WHERE c.business_id = ${businessId}`;
        expect(rows).toEqual([{ status: "open", amount_cents: "899" }]);
        const [attempt] =
          await sql`SELECT p.status FROM billing.payment_attempts p JOIN billing.billing_cycles c ON c.invoice_id = p.invoice_id WHERE c.business_id = ${businessId}`;
        expect(attempt?.status).toBe("failed");
      });
    } finally {
      stripe.declinedMethods.delete(method.id);
    }
    const [cycle] =
      await sql`SELECT invoice_id FROM billing.billing_cycles WHERE business_id = ${businessId}`;
    if (!cycle) throw new Error("Expected billing cycle");
    const response = await request("billing", `/api/v1/billing/invoices/${cycle.invoice_id}`, {
      token: admin.token,
    });
    const detail = (await response.json()) as PublicApiOutputs["invoices"]["get"];
    expect(detail.items).toHaveLength(2);
    expect(detail.items.find((item) => item.sourceRef === usageId)).toMatchObject({
      amountCents: "0.4",
    });
    expect(detail.items.find((item) => item.sourceRef === canceledId)).toBeUndefined();
    const process = required(running, "billing");
    const exited = once(process, "exit");
    process.kill("SIGTERM");
    await exited;
    await sql`UPDATE billing.billing_cycles SET next_attempt_at = now() WHERE business_id = ${businessId}`;
    await startService("billing");
    await eventually(async () => {
      const [invoice] =
        await sql`SELECT status FROM billing.invoices WHERE id = ${cycle.invoice_id}`;
      expect(invoice?.status).toBe("paid");
    });
    expect(
      await sql`SELECT id FROM billing.billing_cycles WHERE business_id = ${businessId}`,
    ).toHaveLength(1);
    expect(
      await sql`SELECT period_start FROM billing.subscription_periods WHERE subscription_id = ${planId}`,
    ).toHaveLength(2);
    const [linked] = await sql`SELECT invoice_id FROM billing.usage_charges WHERE id = ${usageId}`;
    expect(linked?.invoice_id).toBe(cycle.invoice_id);
    const subscriptions = await json<PublicApiOutputs["subscriptions"]["list"]>(
      request("billing", "/api/v1/billing/subscriptions", { token: admin.token }),
    );
    expect(subscriptions.items.find((item) => item.id === planId)).toMatchObject({
      status: "active",
      invoiceId: cycle.invoice_id,
    });
    expect(subscriptions.items.find((item) => item.id === canceledId)).toMatchObject({
      status: "ended",
    });
  });

  test("number release preserves coverage, recovers unknown provider changes, and frees claims after expiry", async () => {
    const admin = await signup("number-lifecycle@example.test");
    await registerTestCard(admin.token);
    expect(
      await status(
        request("billing", "/api/v1/billing/subscriptions", {
          token: admin.token,
          data: { requestId: randomUUID(), product: "plan" },
        }),
      ),
    ).toBe(200);
    didww.offers.set("offer-lifecycle", { number: "16315550301", group: "local" });
    const purchaseId = randomUUID();
    const response = await request("provisioning", "/api/v1/numbers", {
      token: admin.token,
      data: { requestId: purchaseId, availableDidId: "offer-lifecycle" },
    });
    expect(response.status).toBe(200);
    const purchased = (await response.json()) as PublicApiOutputs["numbers"]["purchase"];
    if (!purchased.phoneNumber) throw new Error("Expected owned number");
    const numberId = purchased.phoneNumber.id;
    // Telephony keeps its own copy of the number, so incoming calls never wait on Provisioning.
    const projected = (expected: Record<string, unknown>) =>
      eventually(async () => {
        const [row] =
          await sql`SELECT business_id, e164, status, release_at FROM telephony.numbers WHERE id = ${numberId}`;
        expect(row).toMatchObject(expected);
      });
    await projected({
      business_id: admin.actor.businessId,
      e164: "+16315550301",
      status: "active",
      release_at: null,
    });
    const provider = [...didww.dids.values()].find((did) => did.number === "16315550301");
    if (!provider) throw new Error("Expected provider DID");
    const posts = didww.orderPosts;
    const charges = stripe.charged.size;
    provider.cycles = 0;
    provider.terminated = true;
    await eventually(async () => {
      expect(provider).toMatchObject({ cycles: null, terminated: false, trunkId: "trunk-test" });
    });
    const release = (token = admin.token) =>
      request("provisioning", `/api/v1/numbers/${numberId}`, { token, method: "DELETE" });
    expect(await status(release(""))).toBe(401);
    const other = await signup("other-number-lifecycle@example.test");
    expect(await status(release(other.token))).toBe(404);
    const scheduled = await release();
    expect(scheduled.status).toBe(200);
    expect(await scheduled.json()).toMatchObject({
      number: { id: numberId, status: "release_scheduled" },
      releaseAt: purchased.coverageEnd,
    });
    expect(provider).toMatchObject({ terminated: false, trunkId: "trunk-test" });
    await projected({ status: "release_scheduled", release_at: new Date(purchased.coverageEnd!) });
    expect(await status(release())).toBe(200);
    const [billing] =
      await sql`SELECT renew FROM billing.subscription_items WHERE id = ${purchaseId}`;
    expect(billing?.renew).toBe(false);
    didww.flags.failLifecycle = true;
    try {
      await sql`UPDATE provisioning.numbers SET release_at = now() - interval '1 second', next_attempt_at = now() WHERE id = ${numberId}`;
      await eventually(async () => {
        const [row] =
          await sql`SELECT status, last_error FROM provisioning.numbers WHERE id = ${numberId}`;
        expect(row?.status).toBe("release_scheduled");
        expect(row?.last_error).toBeTruthy();
      });
      expect(provider.trunkId).toBe("trunk-test");
    } finally {
      didww.flags.failLifecycle = false;
    }
    didww.flags.dropLifecycleResponse = true;
    try {
      await vi.waitFor(
        async () => {
          expect(provider).toMatchObject({ trunkId: null, terminated: true, cycles: 0 });
        },
        { timeout: 30_000, interval: 100 },
      );
    } finally {
      didww.flags.dropLifecycleResponse = false;
    }
    const [waiting] = await sql`SELECT status FROM provisioning.numbers WHERE id = ${numberId}`;
    expect(waiting?.status).toBe("release_scheduled");
    const [claim] =
      await sql`SELECT closed_at FROM provisioning.number_orders WHERE id = ${purchaseId}`;
    expect(claim?.closed_at).toBeNull();
    provider.blocked = true;
    await sql`UPDATE provisioning.numbers SET next_attempt_at = now() WHERE id = ${numberId}`;
    await vi.waitFor(
      async () => {
        const [row] =
          await sql`SELECT status, last_error, lease_until, next_attempt_at BETWEEN now() + interval '59 minutes' AND now() + interval '1 hour' AS reconciled FROM provisioning.numbers WHERE id = ${numberId}`;
        expect(row).toMatchObject({
          status: "release_scheduled",
          last_error: null,
          lease_until: null,
          reconciled: true,
        });
      },
      { timeout: 30_000, interval: 100 },
    );
    provider.expiresAt = new Date(Date.now() - 1_000).toISOString();
    await sql`UPDATE provisioning.numbers SET next_attempt_at = now() WHERE id = ${numberId}`;
    await vi.waitFor(
      async () => {
        const [row] = await sql`SELECT status FROM provisioning.numbers WHERE id = ${numberId}`;
        expect(row?.status).toBe("released");
      },
      { timeout: 30_000, interval: 100 },
    );
    await projected({ status: "released" });
    const owned = await json<PublicApiOutputs["numbers"]["list"]>(
      request("provisioning", "/api/v1/numbers", { token: admin.token }),
    );
    expect(owned.items.find((item) => item.id === numberId)).toBeUndefined();
    const [closed] =
      await sql`SELECT closed_at FROM provisioning.number_orders WHERE id = ${purchaseId}`;
    expect(closed?.closed_at).toBeTruthy();
    expect(await json(release())).toMatchObject({ number: { status: "released" } });
    expect(didww.orderPosts).toBe(posts);
    expect(stripe.charged.size).toBe(charges);
  }, 90_000);

  test("number renewal follows Billing coverage and excludes unfulfilled purchases", async () => {
    const admin = await signup("number-renewal@example.test");
    const businessId = admin.actor.businessId;
    await registerTestCard(admin.token);
    const planId = randomUUID();
    expect(
      await status(
        request("billing", "/api/v1/billing/subscriptions", {
          token: admin.token,
          data: { requestId: planId, product: "plan" },
        }),
      ),
    ).toBe(200);
    didww.offers.set("offer-renewal", { number: "16315550302", group: "local" });
    const purchaseId = randomUUID();
    const response = await request("provisioning", "/api/v1/numbers", {
      token: admin.token,
      data: { requestId: purchaseId, availableDidId: "offer-renewal" },
    });
    expect(response.status).toBe(200);
    const purchased = (await response.json()) as PublicApiOutputs["numbers"]["purchase"];
    if (!purchased.phoneNumber) throw new Error("Expected owned number");
    const pendingId = randomUUID();
    expect(
      await status(
        rpc("billing", "purchaseSubscription", {
          businessId,
          requestId: pendingId,
          product: "local_number",
          quantity: 1,
          resourceRef: "+16315550303",
        }),
      ),
    ).toBe(200);
    const posts = didww.orderPosts;
    await sql.begin(async (tx) => {
      const [period] =
        await tx`SELECT period_start AS boundary, ((period_start AT TIME ZONE 'America/New_York' - interval '7 days') AT TIME ZONE 'America/New_York') AS previous_start FROM billing.subscription_items WHERE id = ${planId}`;
      if (!period) throw new Error("Expected billing period");
      await tx`UPDATE billing.accounts SET signed_up_at = ${period.previous_start}, next_billing_at = ${period.boundary} WHERE business_id = ${businessId}`;
      await tx`UPDATE billing.subscription_items SET effective_at = ${period.previous_start}, period_start = ${period.previous_start}, period_end = ${period.boundary} WHERE business_id = ${businessId}`;
      await tx`UPDATE billing.subscription_periods SET period_start = ${period.previous_start}, period_end = ${period.boundary} WHERE subscription_id IN (${planId}, ${purchaseId}, ${pendingId})`;
      // Provisioning rechecks a number when its coverage ends, which this shift just moved to now.
      await tx`UPDATE provisioning.numbers SET next_attempt_at = now() WHERE order_id = ${purchaseId}`;
    });
    await eventually(async () => {
      const [cycle] =
        await sql`SELECT i.status, i.total_cents::text AS amount_cents FROM billing.billing_cycles c JOIN billing.invoices i ON i.id = c.invoice_id WHERE c.business_id = ${businessId}`;
      expect(cycle).toMatchObject({ status: "paid", amount_cents: "1136" });
      const [number] =
        await sql`SELECT n.coverage_end = s.period_end AS synced FROM provisioning.numbers n JOIN billing.subscription_items s ON s.id = n.order_id WHERE n.order_id = ${purchaseId}`;
      expect(number?.synced).toBe(true);
    });
    const [pending] =
      await sql`SELECT retired_at FROM billing.subscription_items WHERE id = ${pendingId}`;
    expect(pending?.retired_at).toBeTruthy();
    expect(didww.orderPosts).toBe(posts);
    expect(
      await status(
        request("billing", `/api/v1/billing/subscriptions/${planId}`, {
          token: admin.token,
          method: "PATCH",
          data: { renew: false },
        }),
      ),
    ).toBe(200);
    await eventually(async () => {
      const [scheduled] =
        await sql`SELECT lease_until IS NULL AND next_attempt_at BETWEEN now() + interval '59 minutes' AND now() + interval '1 hour' AS within_an_hour FROM provisioning.numbers WHERE order_id = ${purchaseId}`;
      expect(scheduled?.within_an_hour).toBe(true);
    });
    await sql`UPDATE provisioning.numbers SET next_attempt_at = now() WHERE order_id = ${purchaseId}`;
    await eventually(async () => {
      const [row] =
        await sql`SELECT status, lease_until FROM provisioning.numbers WHERE order_id = ${purchaseId}`;
      expect(row).toMatchObject({ status: "active", lease_until: null });
    });
  });
});

describe("billing policy recovery regression", () => {
  test("overdue billing blocks only external legs and card replacement restores permission after all debt is paid", async () => {
    const admin = await signupWithPlan("billing-policy@example.test");
    const businessId = admin.actor.businessId;
    await registerTestCard(admin.token);
    const created = await request("pbx", "/api/v1/extensions", {
      token: admin.token,
      data: { number: "101", displayName: "Billing policy phone" },
    });
    expect(created.status).toBe(201);
    const extension = (await created.json()) as PublicApiOutputs["extensions"]["create"];
    const authorize = (external: boolean, token = internalToken, account = businessId) =>
      request("telephony", "/internal/calls/authorize", {
        headers: { authorization: `Bearer ${token}` },
        data: { businessId: account, external },
      });
    const createCycle = async (amountCents: string, hoursAgo: number) => {
      const invoiceId = randomUUID();
      expect(
        await status(
          rpc("billing", "createInvoice", {
            businessId,
            requestId: invoiceId,
            items: [{ description: "Cycle fixture", amountCents }],
          }),
        ),
      ).toBe(200);
      await sql`INSERT INTO billing.billing_cycles (id, business_id, period_start, period_end, invoice_id, next_attempt_at)
        VALUES (${invoiceId}, ${businessId}, now() - ${hoursAgo} * interval '1 hour', now() + interval '6 days', ${invoiceId}, now() + interval '1 day')`;
      await sql`UPDATE billing.accounts SET policy_published = false WHERE business_id = ${businessId}`;
      return invoiceId;
    };
    const first = await createCycle("100", 23);
    await eventually(async () => {
      const [projected] =
        await sql`SELECT past_due_at > now() AS grace FROM telephony.billing_accounts WHERE business_id = ${businessId}`;
      expect(projected?.grace).toBe(true);
      expect(await json(authorize(true))).toMatchObject({ allowed: true });
    });
    expect(await status(authorize(true, "wrong-token"))).toBe(401);
    expect(await json(authorize(true, internalToken, randomUUID()))).toMatchObject({
      allowed: false,
      reason: "billing_unavailable",
    });
    const [activeSnapshot] =
      await sql`SELECT id FROM billing.outbox WHERE aggregate_id = ${businessId} AND type = 'billing.account.updated' ORDER BY aggregate_version DESC LIMIT 1`;
    const telephony = required(running, "telephony");
    const exited = once(telephony, "exit");
    telephony.kill("SIGTERM");
    await exited;
    await sql`UPDATE billing.billing_cycles SET period_start = now() - interval '25 hours' WHERE id = ${first}`;
    const second = await createCycle("200", 26);
    await eventually(async () => {
      const [account] =
        await sql`SELECT status FROM billing.accounts WHERE business_id = ${businessId}`;
      expect(account?.status).toBe("past_due");
    });
    await startService("telephony");
    await eventually(async () => {
      expect(await json(authorize(true))).toMatchObject({
        allowed: false,
        reason: "past_due",
      });
    });
    expect(await json(authorize(false))).toMatchObject({ allowed: true });
    const xml = (section: string, fields: Record<string, string>) =>
      fetch(`${required(urls, "telephony")}/internal/freeswitch/xml`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${internalToken}`,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({ section, ...fields }),
      });
    await eventually(async () => {
      expect(
        await (
          await xml("directory", { domain: extension.realm, user: extension.sipUsername })
        ).text(),
      ).toContain(extension.sipUsername);
    });
    const dialplan = () =>
      xml("dialplan", {
        "Caller-Context": `business_${businessId}`,
        variable_sip_auth_username: extension.sipUsername,
        variable_pbx_business_id: randomUUID(),
      });
    expect(await (await dialplan()).text()).toContain("CALL_REJECTED");
    expect(await (await xml("dialplan", { "Caller-Context": "public" })).text()).toContain(
      "not found",
    );
    const staleActive = randomUUID();
    await sql`INSERT INTO billing.outbox (id, type, aggregate_id, aggregate_version, payload) SELECT ${staleActive}, type, aggregate_id, aggregate_version, payload FROM billing.outbox WHERE id = ${activeSnapshot!.id}`;
    await eventually(async () => {
      expect(await sql`SELECT id FROM telephony.inbox WHERE id = ${staleActive}`).toHaveLength(1);
    });
    expect(await json(authorize(true))).toMatchObject({ allowed: false });
    const [pastDueSnapshot] =
      await sql`SELECT id FROM billing.outbox WHERE aggregate_id = ${businessId} AND type = 'billing.account.updated' ORDER BY aggregate_version DESC LIMIT 1`;
    expect(
      await status(
        request("billing", `/api/v1/billing/invoices/${first}/pay`, {
          token: admin.token,
          data: {},
        }),
      ),
    ).toBe(200);
    expect(await json(authorize(true))).toMatchObject({ allowed: false });
    const setupResponse = await request("billing", "/api/v1/billing/setup-intents", {
      token: admin.token,
      data: { replace: true },
    });
    const setup = (await setupResponse.json()) as PublicApiOutputs["setupIntents"]["create"];
    const declined = stripe.confirm(setup.setupIntentId);
    stripe.declinedMethods.add(declined.id);
    try {
      expect(
        await status(
          request("billing", `/api/v1/billing/setup-intents/${setup.setupIntentId}/complete`, {
            token: admin.token,
            data: {},
          }),
        ),
      ).toBe(200);
      await eventually(async () => {
        const [attempt] =
          await sql`SELECT status FROM billing.payment_attempts WHERE invoice_id = ${second} ORDER BY sequence DESC LIMIT 1`;
        expect(attempt?.status).toBe("failed");
      });
      expect(await json(authorize(true))).toMatchObject({ allowed: false });
    } finally {
      stripe.declinedMethods.delete(declined.id);
    }
    await registerTestCard(admin.token);
    await eventually(async () => {
      const [invoice] = await sql`SELECT status FROM billing.invoices WHERE id = ${second}`;
      expect(invoice?.status).toBe("paid");
      expect(await json(authorize(true))).toMatchObject({ allowed: true });
      expect(
        await json(request("billing", "/api/v1/billing/account", { token: admin.token })),
      ).toMatchObject({ status: "active" });
    });
    expect(await (await dialplan()).text()).toContain("not found");
    const staleBlocked = randomUUID();
    await sql`INSERT INTO billing.outbox (id, type, aggregate_id, aggregate_version, payload) SELECT ${staleBlocked}, type, aggregate_id, aggregate_version, payload FROM billing.outbox WHERE id = ${pastDueSnapshot!.id}`;
    await eventually(async () => {
      expect(await sql`SELECT id FROM telephony.inbox WHERE id = ${staleBlocked}`).toHaveLength(1);
    });
    expect(await json(authorize(true))).toMatchObject({ allowed: true });
  }, 60_000);

  test("card recovery reconciles a charged payment after response loss and a Billing restart", async () => {
    const admin = await signup("billing-policy-recovery@example.test");
    const businessId = admin.actor.businessId;
    await registerTestCard(admin.token);
    const invoiceId = randomUUID();
    expect(
      await status(
        rpc("billing", "createInvoice", {
          businessId,
          requestId: invoiceId,
          items: [{ description: "Overdue recovery fixture", amountCents: "150" }],
        }),
      ),
    ).toBe(200);
    await sql`INSERT INTO billing.billing_cycles (id, business_id, period_start, period_end, invoice_id, next_attempt_at) VALUES (${invoiceId}, ${businessId}, now() - interval '25 hours', now() + interval '6 days', ${invoiceId}, now() + interval '1 day')`;
    await sql`UPDATE billing.accounts SET policy_published = false WHERE business_id = ${businessId}`;
    const authorize = () =>
      request("telephony", "/internal/calls/authorize", {
        headers: { authorization: `Bearer ${internalToken}` },
        data: { businessId, external: true },
      });
    await eventually(async () => {
      expect(await json(authorize())).toMatchObject({
        allowed: false,
        reason: "past_due",
      });
    });
    const charges = stripe.charged.size;
    stripe.faults.dropConfirmationResponses = true;
    try {
      await registerTestCard(admin.token);
      await eventually(async () => {
        expect(stripe.charged.size).toBe(charges + 1);
      });
      const billing = required(running, "billing");
      const exited = once(billing, "exit");
      billing.kill("SIGTERM");
      await exited;
    } finally {
      stripe.faults.dropConfirmationResponses = false;
    }
    await sql`UPDATE billing.billing_cycles SET next_attempt_at = now() WHERE id = ${invoiceId}`;
    await startService("billing");
    await eventually(async () => {
      const [invoice] = await sql`SELECT status FROM billing.invoices WHERE id = ${invoiceId}`;
      expect(invoice?.status).toBe("paid");
      expect(await json(authorize())).toMatchObject({ allowed: true });
    });
    expect(stripe.charged.size).toBe(charges + 1);
    expect(
      await sql`SELECT id FROM billing.payment_attempts WHERE invoice_id = ${invoiceId}`,
    ).toHaveLength(1);
  });

  test("card replacement cancels an authentication-required intent before retrying the new card", async () => {
    const admin = await signup("billing-action-recovery@example.test");
    const businessId = admin.actor.businessId;
    const old = await registerTestCard(admin.token);
    const invoiceId = randomUUID();
    expect(
      await status(
        rpc("billing", "createInvoice", {
          businessId,
          requestId: invoiceId,
          items: [{ description: "Authentication recovery fixture", amountCents: "150" }],
        }),
      ),
    ).toBe(200);
    await sql`INSERT INTO billing.billing_cycles (id, business_id, period_start, period_end, invoice_id, next_attempt_at) VALUES (${invoiceId}, ${businessId}, now() - interval '25 hours', now() + interval '6 days', ${invoiceId}, now() + interval '1 day')`;
    await sql`UPDATE billing.accounts SET policy_published = false WHERE business_id = ${businessId}`;
    stripe.actionMethods.add(old.id);
    try {
      expect(
        await status(
          request("billing", `/api/v1/billing/invoices/${invoiceId}/pay`, {
            token: admin.token,
            data: {},
          }),
        ),
      ).toBe(200);
    } finally {
      stripe.actionMethods.delete(old.id);
    }
    const [original] =
      await sql`SELECT payment_intent_id, status FROM billing.payment_attempts WHERE invoice_id = ${invoiceId}`;
    expect(original?.status).toBe("requires_action");
    const charged = stripe.charged.size;
    const replacement = await registerTestCard(admin.token);
    await eventually(async () => {
      const [invoice] = await sql`SELECT status FROM billing.invoices WHERE id = ${invoiceId}`;
      expect(invoice?.status).toBe("paid");
    });
    expect(stripe.payments.get(original!.payment_intent_id)?.status).toBe("canceled");
    expect(
      await sql`SELECT status, payment_method_id FROM billing.payment_attempts WHERE invoice_id = ${invoiceId} ORDER BY sequence`,
    ).toEqual([
      { status: "failed", payment_method_id: old.id },
      { status: "succeeded", payment_method_id: replacement.id },
    ]);
    expect(stripe.charged.size).toBe(charged + 1);
  });
});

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
import { chromium } from "playwright";
import { hashPassword, sipHa1, tokenHash } from "../packages/runtime/src/auth.ts";
import type { PublicApiOutputs } from "../packages/contracts/src/api.ts";
import catalog from "../services/catalog.json" with { type: "json" };
import { wav } from "../services/calls-media/test/wav-fixture.ts";
import { database, type Transaction } from "../packages/runtime/src/database.ts";
import { broker } from "../packages/runtime/src/messaging.ts";
import { storeAsset, sweepAssets } from "../services/calls-media/src/assets.ts";
import { objectStore } from "../services/calls-media/src/storage.ts";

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

async function eventually(check: () => Promise<void>) {
  await vi.waitFor(check, { timeout: 15_000, interval: 100 });
}

async function startService(name: Application) {
  const { entry, env } = required(commands, name);
  const child = spawn(process.execPath, [entry], { env, stdio: ["ignore", "pipe", "pipe"] });
  processes.push(child);
  running.set(name, child);
  child.stdout?.on("data", (chunk) => logs.push(`${name}: ${chunk}`));
  child.stderr?.on("data", (chunk) => logs.push(`${name}: ${chunk}`));
  try {
    await eventually(async () =>
      expect((await fetch(`${required(urls, name)}/readyz`)).status).toBe(200),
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

// Stands in for a confirmed first payment; the gateway E2E tests cover the real path.
async function activate(businessId: string, paidThrough = new Date(Date.now() + 7 * 86_400_000)) {
  await sql`INSERT INTO billing.accounts (business_id, status, timezone, paid_through)
    VALUES (${businessId}, 'active', 'America/New_York', ${paidThrough})`;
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
    (
      await request("telephony", "/internal/freeswitch/cdr", {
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
      })
    ).status,
  ).toBe(202);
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
  const ingressPort = await freePort();
  origin = `http://127.0.0.1:${ingressPort}`;
  await sql`CREATE EXTENSION pg_trgm`;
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
      PUBLIC_ORIGIN: origin,
      OPERATOR_PASSWORD_HASH: name === "identity" ? operatorPasswordHash : undefined,
      STRIPE_API_URL: gatewayE2e ? process.env.STRIPE_API_URL : "http://127.0.0.1:9",
      STRIPE_JS_URL: gatewayE2e ? process.env.STRIPE_JS_URL : undefined,
      STRIPE_SECRET_KEY: gatewayE2e ? process.env.STRIPE_SECRET_KEY : "sk_integration_only",
      STRIPE_PUBLIC_KEY: gatewayE2e ? process.env.STRIPE_PUBLIC_KEY : "pk_integration_only",
      DIDWW_URL: "http://127.0.0.1:9/v3",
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
      await eventually(async () => expect((await fetch(`${garageAdmin}/health`)).status).toBe(200));
    }
    if (hasDatabase(name)) {
      await run(process.execPath, [entry, "--migrate"], { env });
      // Re-running migrations is a supported deployment operation.
      await run(process.execPath, [entry, "--migrate"], { env });
    }
    commands.set(name, { entry, env });
    await startService(name);
  }
  // A test-only same-origin ingress, matching the production API ownership routes.
  ingress = createHttpServer((request, response) => {
    const path = request.url ?? "/";
    const owner: Application = /^\/api\/v1\/(auth|users|support|operator)(?:\/|\?|$)/.test(path)
      ? "identity"
      : /^\/api\/v1\/(extensions|me\/softphone)(?:\/|\?|$)/.test(path)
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
  await sql?.end();
  await Promise.all([pg?.stop(), rabbit?.stop(), garage?.stop()]);
  if (deployed) await rm(deployed, { recursive: true, force: true });
});

describe("deployed workspace slice", () => {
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
      await eventually(async () => expect((await fetch(`${endpoint}/readyz`)).status).toBe(200));
      const headers = { authorization: `Bearer ${a.token}` };
      expect((await fetch(`${endpoint}/api/v1/calls`, { headers })).status).toBe(200);
      expect((await fetch(`${endpoint}/api/v1/calls/${randomUUID()}`, { headers })).status).toBe(
        404,
      );
      expect(
        (
          await fetch(`${endpoint}/api/v1/audio-assets`, {
            method: "POST",
            headers: { ...headers, "content-type": "audio/wav" },
            body: wav(),
          })
        ).status,
      ).toBe(503);
      expect(
        await (await fetch(`${endpoint}/api/v1/audio-assets`, { headers })).json(),
      ).toMatchObject({ items: [] });
    } finally {
      const exited = once(child, "exit");
      child.kill("SIGTERM");
      await exited;
    }
  });
  test("calls/media OpenAPI describes every operation, parameter, and field and declares WAV binaries", async () => {
    type Node = {
      description?: string;
      properties?: Record<string, Node>;
      $ref?: string;
      [key: string]: unknown;
    };
    type Operation = {
      description?: string;
      parameters?: Node[];
      requestBody?: { content: Record<string, { schema: Node }> };
      responses: Record<string, { content?: Record<string, { schema: Node }> }>;
    };
    const response = await request("web", "/openapi.json");
    expect(response.status).toBe(200);
    const spec = (await response.json()) as {
      paths: Record<string, Record<string, Operation>>;
      components?: { schemas?: Record<string, Node> };
    };
    function description(node: Node) {
      return (
        node.description ??
        (node.$ref
          ? spec.components?.schemas?.[node.$ref.split("/").at(-1)!]?.description
          : undefined)
      );
    }
    function fields(value: unknown, path: string) {
      if (!value || typeof value !== "object") return;
      const node = value as Node;
      for (const [name, property] of Object.entries(node.properties ?? {}))
        expect(description(property), `${path}.${name}`).toBeTruthy();
      for (const [name, child] of Object.entries(node))
        if (name !== "$ref") fields(child, `${path}.${name}`);
      if (node.$ref) fields(spec.components?.schemas?.[node.$ref.split("/").at(-1)!], path);
    }
    let operations = 0;
    for (const [path, methods] of Object.entries(spec.paths)) {
      if (!/^\/(calls|audio-assets|recordings|mailboxes|voicemail-messages)(?:\/|$)/.test(path))
        continue;
      for (const [method, operation] of Object.entries(methods)) {
        operations++;
        expect(operation.description, `${method} ${path}`).toBeTruthy();
        for (const parameter of operation.parameters ?? [])
          expect(
            description(parameter) ?? description(parameter.schema as Node),
            `${method} ${path} parameter`,
          ).toBeTruthy();
        fields(operation.requestBody, `${method} ${path} input`);
        fields(operation.responses, `${method} ${path} output`);
      }
    }
    expect(operations).toBe(16);
    expect(spec.paths["/audio-assets"]!.post!.requestBody!.content).toHaveProperty("audio/wav");
    for (const path of [
      "/audio-assets/{id}/content",
      "/recordings/{id}/content",
      "/voicemail-messages/{id}/content",
    ])
      expect(spec.paths[path]!.get!.responses["200"]!.content).toHaveProperty("audio/wav");
  });
  test("mailbox backfill covers extensions published before queue creation and stale snapshots cannot undo assignment", async () => {
    const a = await signup("vm-backfill@example.test");
    const consumer = required(running, "calls-media"),
      stopped = once(consumer, "exit");
    consumer.kill("SIGTERM");
    await stopped;
    vi.stubEnv("AMQP_URL", rabbit.getAmqpUrl());
    const { connection, channel } = await broker();
    vi.unstubAllEnvs();
    connection.removeAllListeners("close");
    try {
      await channel.deleteQueue("calls_media.extensions");
      const ext = (await (
        await request("pbx", "/api/v1/extensions", {
          token: a.token,
          data: { number: "101", displayName: "Backfill" },
        })
      ).json()) as { id: string; revision: number };
      let snapshot: unknown;
      await eventually(async () => {
        const [row] =
          await sql`SELECT payload, published FROM pbx.outbox WHERE aggregate_id = ${ext.id}`;
        expect(row?.published).toBe(true);
        snapshot = row!.payload;
      });
      await channel.assertQueue("calls_media.extensions", {
        durable: true,
        arguments: { "x-queue-type": "quorum" },
      });
      await channel.bindQueue("calls_media.extensions", "pbx.events", "extension.upserted");
      expect(
        await sql`SELECT id FROM calls_media.voicemail_mailboxes WHERE id = ${ext.id}`,
      ).toHaveLength(0);
      const pbx = required(commands, "pbx");
      await run(process.execPath, [pbx.entry, "--backfill-mailboxes"], {
        env: { DATABASE_URL: pbx.env.DATABASE_URL },
      });
      await startService("calls-media");
      await eventually(async () =>
        expect(
          await sql`SELECT revision, assigned_user_id FROM calls_media.voicemail_mailboxes WHERE id = ${ext.id}`,
        ).toMatchObject([{ revision: ext.revision, assigned_user_id: null }]),
      );
      await request("pbx", `/api/v1/extensions/${ext.id}`, {
        token: a.token,
        method: "PATCH",
        data: { assignedUserId: a.actor.userId },
      });
      await eventually(async () =>
        expect(
          await sql`SELECT revision, assigned_user_id FROM calls_media.voicemail_mailboxes WHERE id = ${ext.id}`,
        ).toMatchObject([{ revision: ext.revision + 1, assigned_user_id: a.actor.userId }]),
      );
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
      await run(process.execPath, [pbx.entry, "--backfill-mailboxes"], {
        env: { DATABASE_URL: pbx.env.DATABASE_URL },
      });
      await eventually(async () =>
        expect(
          await sql`SELECT revision, assigned_user_id FROM calls_media.voicemail_mailboxes WHERE id = ${ext.id}`,
        ).toMatchObject([{ revision: ext.revision + 1, assigned_user_id: a.actor.userId }]),
      );
      expect(
        await sql`SELECT column_name FROM information_schema.columns WHERE table_schema = 'calls_media' AND column_name LIKE '%ha1%'`,
      ).toHaveLength(0);
      expect(await sql`SELECT revision FROM pbx.extensions WHERE id = ${ext.id}`).toMatchObject([
        { revision: ext.revision + 1 },
      ]);
    } finally {
      await connection.close();
    }
  });
  test("voicemail mailbox permissions, greetings, deposits, and phone/web state stay consistent", async () => {
    const a = await signup("vm-a@example.test"),
      b = await signup("vm-b@example.test");
    const members = [];
    for (const email of ["vm-owner@example.test", "vm-other@example.test"]) {
      await request("identity", "/api/v1/users", {
        token: a.token,
        data: { name: "Member", email, password: "member-password" },
      });
      members.push(
        (await (
          await request("identity", "/api/v1/auth/login", {
            data: { email, password: "member-password" },
          })
        ).json()) as PublicApiOutputs["auth"]["login"],
      );
    }
    const owner = members[0]!,
      stranger = members[1]!;
    const extension = (await (
      await request("pbx", "/api/v1/extensions", {
        token: a.token,
        data: { number: "101", displayName: "Mailbox", assignedUserId: owner.actor.userId },
      })
    ).json()) as { id: string };
    const mailbox = extension.id;
    await eventually(async () =>
      expect(
        await (await request("calls-media", "/api/v1/mailboxes", { token: owner.token })).json(),
      ).toMatchObject([{ id: mailbox, extensionNumber: "101", newCount: 0, savedCount: 0 }]),
    );
    expect(
      await (await request("calls-media", "/api/v1/mailboxes", { token: stranger.token })).json(),
    ).toEqual([]);
    expect(
      (
        await request("calls-media", `/api/v1/mailboxes/${mailbox}/messages`, {
          token: stranger.token,
        })
      ).status,
    ).toBe(404);
    const deposit = `/internal/voicemail-messages?businessId=${a.actor.businessId}&mailboxId=${mailbox}&producerMessageId=${randomUUID()}&caller=12015550101&receivedAt=2026-11-12T12:00:00.123456Z`;
    const first = await producerUpload(deposit);
    expect(first.status).toBe(201);
    const { id } = (await first.json()) as { id: string };
    expect(await (await producerUpload(deposit)).json()).toEqual({ id });
    expect((await producerUpload(deposit.replace(".123456Z", ".123457Z"))).status).toBe(409);
    expect(
      (await producerUpload(deposit.replace("caller=12015550101", "caller=other"))).status,
    ).toBe(409);
    expect((await producerUpload(deposit, wav({ dataBytes: 32000 }))).status).toBe(409);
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
      (
        await request("calls-media", internalPath, {
          token: internalToken,
          method: "PATCH",
          data: { heard: true },
        })
      ).status,
    ).toBe(200);
    expect(await list()).toMatchObject({ items: [{ id, folder: "new", heard: true }] });
    expect(
      (
        await request("calls-media", `/api/v1/voicemail-messages/${id}`, {
          token: owner.token,
          method: "PATCH",
          data: { folder: "saved" },
        })
      ).status,
    ).toBe(200);
    expect(await list(true, "saved")).toMatchObject({
      items: [{ id, folder: "saved", heard: true }],
    });
    const content = await request("calls-media", `/api/v1/voicemail-messages/${id}/content`, {
      token: owner.token,
    });
    expect(content.headers.get("content-type")).toMatch(/^audio\/wav/);
    expect(Buffer.from(await content.arrayBuffer())).toEqual(wav());
    const greeting = (await (await upload("/api/v1/audio-assets", a.token)).json()) as {
      id: string;
    };
    const foreign = (await (await upload("/api/v1/audio-assets", b.token)).json()) as {
      id: string;
    };
    expect(
      (
        await request("calls-media", `/api/v1/mailboxes/${mailbox}`, {
          token: owner.token,
          method: "PATCH",
          data: { greetingAssetId: foreign.id },
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await request("calls-media", `/api/v1/mailboxes/${mailbox}`, {
          token: owner.token,
          method: "PATCH",
          data: { greetingAssetId: greeting.id },
        })
      ).status,
    ).toBe(200);
    const phoneGreeting = await request(
      "calls-media",
      `/internal/mailboxes/${mailbox}/greeting?businessId=${a.actor.businessId}`,
      { token: internalToken },
    );
    expect(phoneGreeting.headers.get("content-type")).toMatch(/^audio\/wav/);
    expect(Buffer.from(await phoneGreeting.arrayBuffer())).toEqual(wav());
    expect(
      (
        await request("calls-media", `/api/v1/audio-assets/${greeting.id}`, {
          token: a.token,
          method: "DELETE",
        })
      ).status,
    ).toBe(409);
    for (const [path, method, data] of [
      [`/api/v1/mailboxes/${mailbox}/messages`, "GET", undefined],
      [`/api/v1/mailboxes/${mailbox}`, "PATCH", { greetingAssetId: null }],
      [`/api/v1/voicemail-messages/${id}/content`, "GET", undefined],
      [`/api/v1/voicemail-messages/${id}`, "PATCH", { heard: true }],
      [`/api/v1/voicemail-messages/${id}`, "DELETE", undefined],
    ] as const)
      expect((await request("calls-media", path, { token: b.token, method, data })).status).toBe(
        404,
      );
    expect(
      (
        await request(
          "calls-media",
          `/internal/mailboxes/${mailbox}/messages?businessId=${b.actor.businessId}`,
          { token: internalToken },
        )
      ).status,
    ).toBe(404);
    expect(
      (await request("calls-media", internalPath, { token: internalToken, method: "DELETE" }))
        .status,
    ).toBe(200);
    expect(
      (await request("calls-media", internalPath, { token: internalToken, method: "DELETE" }))
        .status,
    ).toBe(200);
    expect((await producerUpload(deposit)).status).toBe(200);
    expect(await list(true, "saved")).toMatchObject({ items: [] });
    expect(await list(false, "deleted")).toMatchObject({
      items: [{ id, folder: "deleted", heard: true }],
    });
    for (const path of [
      `/api/v1/voicemail-messages/${id}/content`,
      `/internal/voicemail-messages/${id}/content?businessId=${a.actor.businessId}`,
    ])
      expect(
        (
          await request("calls-media", path, {
            token: path.startsWith("/internal/") ? internalToken : owner.token,
          })
        ).status,
      ).toBe(404);
    await restartService("calls-media");
    expect(
      await sql`SELECT a.id FROM calls_media.audio_assets a JOIN calls_media.voicemail_messages m ON m.asset_id = a.id WHERE m.id = ${id}`,
    ).toHaveLength(1);
    expect(
      (
        await producerUpload(
          deposit
            .replace(mailbox, randomUUID())
            .replace(/producerMessageId=[^&]+/, `producerMessageId=${randomUUID()}`),
        )
      ).status,
    ).toBe(404);
  });
  test("voicemail paging traverses tied timestamps in both directions and rejects disabled deposits", async () => {
    const a = await signup("vm-paging@example.test");
    const { id: mailbox } = (await (
      await request("pbx", "/api/v1/extensions", {
        token: a.token,
        data: { number: "101", displayName: "Paged" },
      })
    ).json()) as { id: string };
    await eventually(async () =>
      expect(
        await (await request("calls-media", "/api/v1/mailboxes", { token: a.token })).json(),
      ).toMatchObject([{ id: mailbox }]),
    );
    for (let i = 0; i < 105; i++)
      expect(
        (
          await producerUpload(
            `/internal/voicemail-messages?businessId=${a.actor.businessId}&mailboxId=${mailbox}&producerMessageId=${randomUUID()}&caller=101&receivedAt=2026-11-12T12:00:00Z`,
          )
        ).status,
      ).toBe(201);
    const lists: string[][] = [];
    for (const internal of [false, true]) {
      let cursor: string | null = null;
      const ids: string[] = [];
      do {
        const path = internal
          ? `/internal/mailboxes/${mailbox}/messages?businessId=${a.actor.businessId}`
          : `/api/v1/mailboxes/${mailbox}/messages?folder=new`;
        const page = (await (
          await request("calls-media", `${path}&limit=37${cursor ? `&cursor=${cursor}` : ""}`, {
            token: internal ? internalToken : a.token,
          })
        ).json()) as { items: { id: string }[]; nextCursor: string | null };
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
      (
        await producerUpload(
          `/internal/voicemail-messages?businessId=${a.actor.businessId}&mailboxId=${mailbox}&producerMessageId=${randomUUID()}&caller=101&receivedAt=2026-11-12T12:00:00Z`,
        )
      ).status,
    ).toBe(409);
    expect(
      (await request("calls-media", `/api/v1/mailboxes/${mailbox}/messages`, { token: a.token }))
        .status,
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
      await eventually(async () => expect((await fetch(`${endpoint}/readyz`)).status).toBe(200));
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
      expect((await producerUpload(path)).status).toBe(200);
      expect(
        (await producerUpload(path.replace(a.actor.businessId, b.actor.businessId))).status,
      ).toBe(409);
      expect((await producerUpload(path, wav({ dataBytes: 32000 }))).status).toBe(409);
      expect((await producerUpload(path.replace("12:00:00", "12:00:01"))).status).toBe(409);
      const precise = path.replace(producer, randomUUID()).replace("12:00:00Z", "12:00:00.123456Z");
      expect((await producerUpload(precise)).status).toBe(201);
      expect((await producerUpload(precise.replace(".123456Z", ".123457Z"))).status).toBe(409);
      const preciseRow = (await (await producerUpload(precise)).json()) as { id: string };
      expect(
        (
          await request("calls-media", `/api/v1/recordings/${preciseRow.id}`, {
            token: a.token,
            method: "DELETE",
          })
        ).status,
      ).toBe(200);
      expect(
        await (await request("calls-media", "/api/v1/recordings", { token: a.token })).json(),
      ).toMatchObject({ items: [{ id, sessionId, byteSize: 16044 }] });
      const content = await request("calls-media", `/api/v1/recordings/${id}/content`, {
        token: a.token,
      });
      expect(content.headers.get("content-type")).toMatch(/^audio\/wav/);
      expect(Buffer.from(await content.arrayBuffer())).toEqual(wav());
      for (const method of ["GET", "DELETE"])
        expect(
          (
            await request(
              "calls-media",
              `/api/v1/recordings/${id}${method === "GET" ? "/content" : ""}`,
              { token: b.token, method },
            )
          ).status,
        ).toBe(404);
      await postCall(a.actor.businessId, sessionId);
      await eventually(async () =>
        expect(
          await (
            await request("calls-media", `/api/v1/calls/${sessionId}`, { token: a.token })
          ).json(),
        ).toMatchObject({ recordings: [{ id }], legs: [{}] }),
      );
      expect(
        (
          await request("calls-media", `/api/v1/recordings/${id}`, {
            token: a.token,
            method: "DELETE",
          })
        ).status,
      ).toBe(200);
      expect((await producerUpload(path)).status).toBe(200);
      expect(
        await (
          await request("calls-media", `/api/v1/calls/${sessionId}`, { token: a.token })
        ).json(),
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
    const member = (await (
      await request("identity", "/api/v1/auth/login", {
        data: { email: "recording-member@example.test", password: "member-password" },
      })
    ).json()) as { token: string };
    expect(
      (await request("calls-media", "/api/v1/recordings", { token: member.token })).status,
    ).toBe(403);
    const session = randomUUID();
    const path = `/internal/recordings?businessId=${a.actor.businessId}&sessionId=${session}&producerRecordingId=${randomUUID()}&startedAt=2026-11-12T12:00:00Z`;
    expect(
      (
        await fetch(`${required(urls, "calls-media")}${path}`, {
          method: "POST",
          headers: { "content-type": "audio/wav" },
          body: wav(),
        })
      ).status,
    ).toBe(401);
    expect((await producerUpload(path.replace(session, "invalid"))).status).toBe(400);
    expect((await producerUpload(path, wav({ channels: 2 }))).status).toBe(400);
    expect((await producerUpload(path, Buffer.alloc(32 * 1024 * 1024 + 1))).status).toBe(413);
    expect((await producerUpload(path, wav({ dataBytes: 32 * 1024 * 1024 - 44 }))).status).toBe(
      201,
    );
    await postCall(a.actor.businessId, session);
    await eventually(async () =>
      expect(
        await (
          await request("calls-media", `/api/v1/calls/${session}`, { token: member.token })
        ).json(),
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
      put: async (key: string, bytes: Uint8Array) => {
        objects.set(key, bytes);
      },
      get: async () => null,
      remove: async (key: string) => {
        objects.delete(key);
      },
    };
    const deps = { sql: client, db, store };
    const businessId = randomUUID();
    const input = {
      businessId,
      kind: "greeting" as const,
      name: null,
      bytes: wav(),
      createdByUserId: null,
    };
    try {
      const paused = new Proxy(client, {
        get(target, property, receiver) {
          if (property === "begin")
            return async (fn: (tx: Transaction) => Promise<unknown>) => {
              await client`DELETE FROM calls_media.audio_assets WHERE business_id = ${businessId}`;
              return client.begin(fn);
            };
          return Reflect.get(target, property, receiver);
        },
      });
      await expect(storeAsset({ ...deps, sql: paused }, input)).rejects.toMatchObject({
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
          input,
        ),
      ).rejects.toThrow();
      await expect(
        storeAsset(deps, input, async () => {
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
    } finally {
      await client.end();
    }
  });
  test("call history and readiness survive an audio storage outage", async () => {
    const a = await signup("storage-outage@example.test");
    const sessionId = randomUUID();
    await postCall(a.actor.businessId, sessionId);
    await eventually(async () =>
      expect(
        (await request("calls-media", `/api/v1/calls/${sessionId}`, { token: a.token })).status,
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
      expect((await request("calls-media", "/api/v1/calls", { token: a.token })).status).toBe(200);
      expect(
        (await request("calls-media", `/api/v1/calls/${sessionId}`, { token: a.token })).status,
      ).toBe(200);
      expect((await request("calls-media", "/readyz")).status).toBe(200);
      expect(
        (await request("calls-media", `/api/v1/audio-assets/${id}/content`, { token: a.token }))
          .status,
      ).toBe(503);
    } finally {
      await run("docker", ["start", garage.getId()]);
      await eventually(async () => expect((await fetch(`${garageAdmin}/health`)).status).toBe(200));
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
      await (await request("calls-media", `/api/v1/audio-assets/${id}`, { token: a.token })).json(),
    ).toMatchObject({ id, name: "Greeting", durationMs: 1000, byteSize: 16044 });
    for (const token of [a.token]) {
      const content = await request("calls-media", `/api/v1/audio-assets/${id}/content`, { token });
      expect(content.status).toBe(200);
      expect(content.headers.get("content-type")).toMatch(/^audio\/wav/);
      expect(Buffer.from(await content.arrayBuffer())).toEqual(wav());
    }
    expect(
      await (await request("calls-media", "/api/v1/audio-assets", { token: a.token })).json(),
    ).toMatchObject({ items: [{ id }] });
    expect(
      await (await request("calls-media", "/api/v1/audio-assets", { token: b.token })).json(),
    ).toMatchObject({ items: [] });
    for (const suffix of ["", "/content"])
      expect(
        (await request("calls-media", `/api/v1/audio-assets/${id}${suffix}`, { token: b.token }))
          .status,
      ).toBe(404);
    expect(
      (
        await request("calls-media", `/api/v1/audio-assets/${id}`, {
          token: b.token,
          method: "DELETE",
        })
      ).status,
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
      (
        await request("calls-media", `/api/v1/audio-assets/${id}`, {
          token: a.token,
          method: "DELETE",
        })
      ).status,
    ).toBe(200);
    expect(
      (await request("calls-media", `/api/v1/audio-assets/${id}`, { token: a.token })).status,
    ).toBe(404);
    await restartService("calls-media");
    await eventually(async () =>
      expect(await sql`SELECT id FROM calls_media.audio_assets WHERE id = ${id}`).toHaveLength(0),
    );
    expect(await store.get(`${a.actor.businessId}/${id}.wav`)).toBeNull();
  });
  test("greeting uploads reject malformed WAV, wrong MIME, and oversized bodies", async () => {
    const a = await signup("audio-invalid@example.test");
    for (const [bytes, type, status] of [
      [wav({ channels: 2 }), "audio/wav", 400],
      [Buffer.from("text"), "audio/wav", 400],
      [wav(), "application/octet-stream", 415],
      [Buffer.alloc(10 * 1024 * 1024 + 1), "audio/wav", 413],
    ] as const)
      expect((await upload("/api/v1/audio-assets", a.token, bytes, type)).status).toBe(status);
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
  test("session migration repairs mixed-tenant ranges and enforces tenant foreign keys", async () => {
    const database = `calls_upgrade_${randomUUID().replaceAll("-", "")}`;
    await sql`CREATE DATABASE ${sql(database)}`;
    const url = new URL(pg.getConnectionUri());
    url.pathname = `/${database}`;
    const legacy = postgres(url.toString(), { max: 1 });
    try {
      await legacy`CREATE EXTENSION pg_trgm`;
      await legacy`CREATE SCHEMA calls_media`;
      for (const name of ["0000_initial", "0001_numeric_amounts"])
        await legacy.unsafe(await readFile(`services/calls-media/drizzle/${name}.sql`, "utf8"));
      const session = randomUUID(),
        a = randomUUID(),
        b = randomUUID();
      await legacy`INSERT INTO calls_media.call_sessions VALUES (${session}, ${a}, '2020-01-01', '2030-01-01')`;
      for (const [business, start, end] of [
        [a, "2026-01-01", "2026-01-02"],
        [b, "2026-02-01", "2026-02-02"],
      ])
        await legacy`INSERT INTO calls_media.call_legs (session_id, business_id, source, source_leg_id, direction, caller, callee, external, started_at, ended_at, answered_seconds, outcome)
          VALUES (${session}, ${business!}, 'freeswitch', ${randomUUID()}, 'internal', '101', '102', false, ${start!}, ${end!}, 0, 'no_answer')`;
      await legacy.unsafe(
        await readFile("services/calls-media/drizzle/0002_tenant_sessions.sql", "utf8"),
      );
      expect(
        await legacy`SELECT business_id, started_at::text, ended_at::text FROM calls_media.call_sessions ORDER BY started_at`,
      ).toEqual([
        {
          business_id: a,
          started_at: "2026-01-01 00:00:00+00",
          ended_at: "2026-01-02 00:00:00+00",
        },
        {
          business_id: b,
          started_at: "2026-02-01 00:00:00+00",
          ended_at: "2026-02-02 00:00:00+00",
        },
      ]);
      await expect(
        legacy`UPDATE calls_media.call_legs SET business_id = ${randomUUID()} WHERE business_id = ${a}`,
      ).rejects.toMatchObject({ code: "23503" });
    } finally {
      await legacy.end();
    }
  });

  test("support is shared across business users, payment-independent, and tenant-scoped", async () => {
    const admin = await signup("support-admin@example.test");
    const other = await signup("support-other@example.test", false);
    const members = [];
    for (const name of ["Alice", "Bob"]) {
      expect(
        (
          await request("identity", "/api/v1/users", {
            token: admin.token,
            data: { name, email: `support-${name}@example.test`, password: "member-test-password" },
          })
        ).status,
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
    expect((await request("identity", path)).status).toBe(401);
    for (const data of [
      { subject: " ", description: "Problem" },
      { subject: "Problem", description: "\n\t" },
      { subject: "x".repeat(201), description: "Problem" },
      { subject: "Problem", description: "x".repeat(4001) },
      { subject: "Problem", description: "Details", businessId: other.actor.businessId },
    ])
      expect((await request("identity", path, { token: alice.token, data })).status).toBe(400);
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
      const listing = (await (
        await request("identity", path, { token })
      ).json()) as PublicApiOutputs["support"]["tickets"]["list"];
      expect(listing.items.map((item: { id: string }) => item.id)).toEqual([ticket.id]);
      expect((await request("identity", `${path}/${ticket.id}`, { token })).status).toBe(200);
    }
    for (const suffix of [`/${ticket.id}`, `/${randomUUID()}`]) {
      expect((await request("identity", `${path}${suffix}`, { token: other.token })).status).toBe(
        404,
      );
      expect(
        (await request("identity", `${path}${suffix}/close`, { token: other.token, data: {} }))
          .status,
      ).toBe(404);
    }
    expect(
      (
        (await (
          await request("identity", path, { token: other.token })
        ).json()) as PublicApiOutputs["support"]["tickets"]["list"]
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
    const again = await (
      await request("identity", `${path}/${ticket.id}/close`, { token: alice.token, data: {} })
    ).json();
    expect(again).toEqual(closes[0]);
    expect(
      (
        (await (
          await request("identity", `${path}?status=open`, { token: bob.token })
        ).json()) as PublicApiOutputs["support"]["tickets"]["list"]
      ).items,
    ).toEqual([]);
    for (const subject of ["Second", "Third"]) {
      expect(
        (
          await request("identity", path, {
            token: bob.token,
            data: { subject, description: "Details" },
          })
        ).status,
      ).toBe(201);
    }
    await sql`UPDATE identity.support_tickets SET created_at = '2026-01-01T00:00:00Z' WHERE business_id = ${admin.actor.businessId}`;
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const page = (await (
        await request("identity", `${path}?limit=1${cursor ? `&cursor=${cursor}` : ""}`, {
          token: alice.token,
        })
      ).json()) as PublicApiOutputs["support"]["tickets"]["list"];
      expect(page.items).toHaveLength(1);
      seen.push(page.items[0]!.id);
      cursor = page.nextCursor;
    } while (cursor);
    expect(new Set(seen).size).toBe(3);
    expect(
      (await request("identity", `${path}?cursor=broken`, { token: alice.token })).status,
    ).toBe(400);
    expect(
      (
        await request("identity", `${path}?businessId=${other.actor.businessId}`, {
          token: alice.token,
        })
      ).status,
    ).toBe(400);
  });

  test("operator sessions expose all businesses without granting customer privileges", async () => {
    const path = "/api/v1/operator";
    const customer = await signup("operator-customer@example.test", false);
    const other = await signup("operator-other@example.test", false);
    const closed = (await (
      await request("identity", "/api/v1/support/tickets", {
        token: customer.token,
        data: { subject: "Operator closed issue", description: "Resolved issue" },
      })
    ).json()) as PublicApiOutputs["support"]["tickets"]["create"];
    expect(
      (
        await request("identity", `/api/v1/support/tickets/${closed.id}/close`, {
          token: customer.token,
          data: {},
        })
      ).status,
    ).toBe(200);
    expect(
      (await request("identity", `${path}/support/tickets`, { token: customer.token })).status,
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
      (
        await request("identity", `${path}/auth/login`, {
          data: { username: "operator", password: "wrong" },
        })
      ).status,
    ).toBe(429);
    expect((await request("identity", "/api/v1/auth/me", { token: login.token })).status).toBe(401);
    expect(
      (await request("identity", "/api/v1/support/tickets", { token: login.token })).status,
    ).toBe(401);
    const listing = (await (
      await request("identity", `${path}/support/tickets?status=closed`, { headers: { cookie } })
    ).json()) as PublicApiOutputs["operator"]["support"]["tickets"]["list"];
    expect(listing.items.some((item) => item.id === closed.id)).toBe(true);
    expect(listing.items[0]).toHaveProperty("businessName");
    const created = (await (
      await request("identity", "/api/v1/support/tickets", {
        token: other.token,
        data: { subject: "Another business", description: "Operator can read this too" },
      })
    ).json()) as PublicApiOutputs["support"]["tickets"]["create"];
    expect(
      (await request("identity", `${path}/support/tickets/${created.id}`, { token: login.token }))
        .status,
    ).toBe(200);
    await sql`UPDATE identity.operator_sessions SET expires_at = now() - interval '1 second' WHERE token_hash = ${tokenHash(login.token)}`;
    expect((await request("identity", `${path}/auth/me`, { token: login.token })).status).toBe(401);
    expect(
      (await request("identity", `${path}/auth/logout`, { token: login.token, data: {} })).status,
    ).toBe(200);
    expect(
      (await request("identity", `${path}/auth/logout`, { token: login.token, data: {} })).status,
    ).toBe(200);
    await eventually(async () => {
      response = await request("identity", `${path}/auth/login`, {
        data: { username: "operator", password: operatorPassword },
      });
      expect(response.status).toBe(200);
    });
    const second = (await response!.json()) as { token: string };
    expect(
      (await request("identity", `${path}/auth/logout`, { token: second.token, data: {} })).status,
    ).toBe(200);
    expect((await request("identity", `${path}/auth/me`, { token: second.token })).status).toBe(
      401,
    );
    await eventually(async () => {
      expect(
        (
          await request("identity", `${path}/auth/login`, {
            data: { username: "operator", password: "wrong" },
          })
        ).status,
      ).toBe(401);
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
        (await request("identity", "/api/v1/operator/auth/me", { token: oldSession.token })).status,
      ).toBe(401);
      expect(
        (
          await request("identity", "/api/v1/operator/auth/login", {
            data: { username: "operator", password: operatorPassword },
          })
        ).status,
      ).toBe(401);
      await eventually(async () => {
        expect(
          (
            await request("identity", "/api/v1/operator/auth/login", {
              data: { username: "operator", password: newPassword },
            })
          ).status,
        ).toBe(200);
      });
      await restart(undefined);
      expect(
        (
          await request("identity", "/api/v1/operator/auth/login", {
            data: { username: "operator", password: newPassword },
          })
        ).status,
      ).toBe(401);
      expect(
        (await request("identity", "/api/v1/support/tickets", { token: customer.token })).status,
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
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      page.setDefaultTimeout(8000);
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
      const ticket = (await (
        await request("identity", "/api/v1/support/tickets", {
          token: customer.token,
          data: { subject: "Arrived after pagination", description: "New live ticket" },
        })
      ).json()) as PublicApiOutputs["support"]["tickets"]["create"];
      const row = page.getByRole("row").filter({ hasText: "Arrived after pagination" });
      await row.waitFor();
      expect(
        (
          await request("identity", `/api/v1/support/tickets/${ticket.id}/close`, {
            token: customer.token,
            data: {},
          })
        ).status,
      ).toBe(200);
      await row.waitFor({ state: "detached" });
      if (!session) throw new Error("Operator login did not return a session");
      await sql`UPDATE identity.operator_sessions SET expires_at = now() - interval '1 second' WHERE token_hash = ${tokenHash(session.token)}`;
      await page.getByRole("button", { name: "Log out", exact: true }).click();
      await expect.poll(() => new URL(page.url()).pathname).toBe("/login");
    } finally {
      await browser.close();
    }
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
    expect((await request("web", asset)).status).toBe(200);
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
      expect((await request("web", path)).status).toBe(404);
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
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      page.setDefaultTimeout(5000);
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
      const [owner] =
        await sql`SELECT business_id FROM identity.users WHERE email = 'react-admin@example.test'`;
      await activate(owner?.business_id);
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
    } finally {
      await browser.close();
    }
  });

  test("softphone registers and unregisters on logout", async () => {
    const email = "browser-phone@example.test";
    const admin = await signup(email);
    expect(
      (
        await request("pbx", "/api/v1/extensions", {
          token: admin.token,
          data: {
            number: "401",
            displayName: "Browser phone",
            assignedUserId: admin.actor.userId,
          },
        })
      ).status,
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
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      page.setDefaultTimeout(5000);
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
    } finally {
      await browser.close();
    }
  });

  test("switching business sessions shows the current business's extensions", async () => {
    const first = await signup("browser-first@example.test");
    await signup("browser-second@example.test");
    expect(
      (
        await request("pbx", "/api/v1/extensions", {
          token: first.token,
          data: { number: "501", displayName: "First business only" },
        })
      ).status,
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
    const admin = await signup("admin@example.test");
    const other = await signup("other@example.test");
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
    const listing = (await (
      await request("pbx", "/api/v1/extensions", { token: admin.token })
    ).json()) as PublicApiOutputs["extensions"]["list"];
    expect(listing).toHaveLength(1);
    expect(listing[0]).not.toHaveProperty("sipPassword");
    expect(listing[0]).not.toHaveProperty("sipHa1");
    const bootstrapResponse = await request("pbx", "/api/v1/me/softphone", { token: login.token });
    expect(bootstrapResponse.headers.get("cache-control")).toBe("no-store");
    const bootstrap = (await bootstrapResponse.json()) as PublicApiOutputs["softphone"];
    expect(bootstrap.authorizationHa1).toBe(
      sipHa1(extension.sipUsername, extension.realm, extension.sipPassword),
    );
    expect((await request("pbx", "/api/v1/me/softphone", { token: admin.token })).status).toBe(404);
    expect(
      (
        await request("pbx", "/api/v1/extensions", {
          token: login.token,
          data: { number: "102", displayName: "Denied" },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await request("pbx", "/api/v1/extensions", {
          token: other.token,
          data: { number: "101", displayName: "Denied assignment", assignedUserId: member.id },
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await request("pbx", "/api/v1/extensions", {
          token: admin.token,
          data: { number: "102", displayName: "Duplicate assignment", assignedUserId: member.id },
        })
      ).status,
    ).toBe(409);
    expect(
      await (await request("pbx", "/api/v1/extensions", { token: other.token })).json(),
    ).toEqual([]);

    await eventually(async () => {
      const response = await request("telephony", `/api/v1/runtime/extensions/${extension.id}`, {
        token: admin.token,
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ revision: 1 });
    });
    const xmlRequest = () =>
      fetch(`${required(urls, "telephony")}/internal/freeswitch/xml`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${internalToken}`,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          section: "directory",
          domain: extension.realm,
          user: extension.sipUsername,
        }),
      });
    expect(await (await xmlRequest()).text()).toContain("Member &lt;phone&gt;");
    expect((await request("telephony", "/internal/freeswitch/xml", { data: {} })).status).toBe(401);
    const disabled = await request("pbx", `/api/v1/extensions/${extension.id}`, {
      method: "PATCH",
      token: admin.token,
      data: { enabled: false },
    });
    expect(disabled.status).toBe(200);
    await eventually(async () => expect(await (await xmlRequest()).text()).toContain("not found"));
    expect((await request("pbx", "/api/v1/me/softphone", { token: login.token })).status).toBe(404);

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
    expect((await request("identity", "/api/v1/auth/me", { headers: { cookie } })).status).toBe(
      200,
    );
    expect(
      (await request("identity", "/api/v1/auth/logout", { token: login.token, data: {} })).status,
    ).toBe(200);
    expect((await request("identity", "/api/v1/auth/me", { token: login.token })).status).toBe(401);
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
        (
          await request("telephony", "/internal/freeswitch/cdr", {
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
          })
        ).status,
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
        (await request("calls-media", `/api/v1/calls/${path}`, { token: c.token })).status,
      ).toBe(404);
    expect((await request("calls-media", "/api/v1/calls/invalid", { token: a.token })).status).toBe(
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
    const first = (await (
      await request("calls-media", "/api/v1/calls?limit=1", { token: admin.token })
    ).json()) as PublicApiOutputs["calls"]["list"];
    expect(first.nextCursor).toBeTruthy();
    const second = (await (
      await request("calls-media", `/api/v1/calls?limit=1&cursor=${first.nextCursor}`, {
        token: admin.token,
      })
    ).json()) as PublicApiOutputs["calls"]["list"];
    expect(second.items).toHaveLength(1);
    expect(second.items[0]?.id).toBeTypeOf("string");
    expect(first.items[0]?.id).toBeTypeOf("string");
    expect(second.items[0]?.id).not.toBe(first.items[0]?.id);
    expect(second.nextCursor).toBeNull();
    // Rated amounts are fractional cents and must reach the API exactly, without float rounding.
    await sql`UPDATE calls_media.call_legs SET cost_cents = 0.508, charge_cents = 6.6
      WHERE source_leg_id = ${legs[0]}`;
    const rated = (await (
      await request("calls-media", "/api/v1/calls?q=201555", { token: admin.token })
    ).json()) as PublicApiOutputs["calls"]["list"];
    expect(rated.items.find((item) => item.sourceLegId === legs[0])).toMatchObject({
      costCents: "0.508",
      chargeCents: "6.6",
    });
    expect(
      await sql`SELECT count(*)::int AS count FROM telephony.cdr_receipts WHERE source_leg_id IN ${sql([...legs])}`,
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

  test("the public price list is served from the rate decks shipped in the billing artifact", async () => {
    const response = await request("billing", "/api/v1/billing/catalog");
    expect(response.status).toBe(200);
    const catalog = (await response.json()) as PublicApiOutputs["catalog"];
    expect(catalog.destinations).toContainEqual(
      expect.objectContaining({ prefix: "1204", region: "international", pricePerMinute: "0.03" }),
    );
  });

  test("phone numbers require a session and start empty for a new business", async () => {
    expect((await request("provisioning", "/api/v1/numbers")).status).toBe(401);
    const admin = await signup("numbers@example.test");
    const response = await request("provisioning", "/api/v1/numbers", { token: admin.token });
    expect(response.status).toBe(200);
    expect((await response.json()) as PublicApiOutputs["numbers"]["list"]).toEqual({ items: [] });
  });

  test("missing billing accounts report pending without provisioning on GET", async () => {
    const config = await request("web", "/config.json");
    expect(config.headers.get("cache-control")).toBe("no-store");
    expect(Object.keys((await config.json()) as Record<string, unknown>)).toEqual(["stripeJsUrl"]);
    expect((await request("billing", "/api/v1/billing/account")).status).toBe(401);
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
      (
        await request("web", "/api/v1/billing/account", {
          token: admin.token,
        })
      ).status,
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
      expect((await request("billing", path, { data: {} })).status).toBe(401);
      expect((await request("billing", path, { token: member.token, data: {} })).status).toBe(403);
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
    expect((await request("identity", "/api/v1/auth/me", { token })).status).toBe(200);
    expect((await request("billing", "/api/v1/billing/account", { token })).status).toBe(200);
    // Past-due businesses keep access; only their outgoing calls are restricted.
    await activate(actor.businessId, new Date(Date.now() - 2 * 86_400_000));
    expect(
      await (await request("billing", "/api/v1/billing/account", { token })).json(),
    ).toMatchObject({ status: "past_due" });
    expect((await request("pbx", "/api/v1/extensions", { token })).status).toBe(200);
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
      const browser = await chromium.launch({ headless: true });
      try {
        const page = await browser.newPage();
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
      } finally {
        await browser.close();
      }
    },
    60_000,
  );

  test("cross-site and form-based authenticated mutations are rejected", async () => {
    expect(
      (
        await request("identity", "/api/v1/auth/login", {
          data: { email: "a@example.test", password: "password" },
          headers: { origin: "https://attacker.test" },
        })
      ).status,
    ).toBe(403);
    const response = await fetch(`${required(urls, "identity")}/api/v1/auth/logout`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "",
    });
    expect(response.status).toBe(415);
  });
});

import { beforeAll, afterAll, afterEach, describe, expect, test, vi } from "vitest";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { RabbitMQContainer, type StartedRabbitMQContainer } from "@testcontainers/rabbitmq";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import { cp, mkdtemp, rm } from "node:fs/promises";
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
      ...(options.data ? { "content-type": "application/json" } : {}),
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

beforeAll(async () => {
  await run("pnpm", ["build"]);
  const operatorPasswordHash = await hashPassword(operatorPassword);
  // Run only deployment artifacts, without access to workspace node_modules.
  deployed = await mkdtemp(join(tmpdir(), "pbx-integration-"));
  [pg, rabbit] = await Promise.all([
    new PostgreSqlContainer("postgres:18-alpine").withDatabase("pbx").start(),
    new RabbitMQContainer("rabbitmq:4.2-alpine").start(),
  ]);
  sql = postgres(pg.getConnectionUri(), { max: 1 });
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
    };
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
    const owner: Application = /^\/api\/v1\/(auth|users|support|operator)(?:\/|\?|$)/.test(path)
      ? "identity"
      : /^\/api\/v1\/(extensions|call-features|me\/softphone)(?:\/|\?|$)/.test(path)
        ? "pbx"
        : /^\/api\/v1\/calls(?:\/|\?|$)/.test(path)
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
  await Promise.all([pg?.stop(), rabbit?.stop()]);
  if (deployed) await rm(deployed, { recursive: true, force: true });
});

describe("deployed workspace slice", () => {
  test("routes forwarding, ring groups, and IVR menus through dialplan callbacks", async () => {
    const owner = await signup("call-features@example.test");
    const businessId = owner.actor.businessId;
    const post = (path: string, data: unknown, method = "POST") =>
      request("pbx", path, { token: owner.token, method, data });
    for (const number of ["101", "102"])
      expect(
        (await post("/api/v1/extensions", { number, displayName: `Ext ${number}` })).status,
      ).toBe(201);
    const extensions = (await (
      await request("pbx", "/api/v1/extensions", { token: owner.token })
    ).json()) as PublicApiOutputs["extensions"]["list"];
    const ext101 = extensions.find((extension) => extension.number === "101")!;

    // Destinations must exist; numbers are shared across extensions and features.
    expect(
      (await post(`/api/v1/extensions/${ext101.id}`, { forwardNoAnswer: "200" }, "PATCH")).status,
    ).toBe(400);
    const group = {
      number: "200",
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
    expect((await post("/api/v1/call-features", { ...group, number: "101" })).status).toBe(409);
    const createdGroup = await post("/api/v1/call-features", group);
    expect(createdGroup.status).toBe(201);
    const groupId = ((await createdGroup.json()) as PublicApiOutputs["callFeatures"]["create"]).id;
    // Nested menus: a digit routes to a numberless submenu by id.
    const createdSubmenu = await post("/api/v1/call-features", {
      number: null,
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
      number: "300",
      name: "Main menu",
      config: {
        kind: "ivr_menu",
        entries: { "1": "200", "2": submenuId },
        timeoutSeconds: 5,
        repeats: 0,
        timeoutDestination: "101",
        invalidDestination: null,
      },
    };
    expect(
      (
        await post("/api/v1/call-features", {
          ...menu,
          config: { ...menu.config, timeoutDestination: "300" },
        })
      ).status,
    ).toBe(400);
    const createdMenu = await post("/api/v1/call-features", menu);
    expect(createdMenu.status).toBe(201);
    const menuId = ((await createdMenu.json()) as PublicApiOutputs["callFeatures"]["create"]).id;
    expect((await post("/api/v1/extensions", { number: "300", displayName: "Taken" })).status).toBe(
      409,
    );
    // Forward targets may be internal numbers or feature ids.
    expect(
      (
        await post(
          `/api/v1/extensions/${ext101.id}`,
          { forwardNoAnswer: "200", forwardBusy: menuId },
          "PATCH",
        )
      ).status,
    ).toBe(200);

    const url = new URL(pg.getConnectionUri());
    url.username = "pbx_kamailio";
    url.password = "integration-only-password";
    const adapter = postgres(url.toString(), { max: 1 });
    try {
      await eventually(async () => {
        const rows =
          await adapter`SELECT number, username, forward_no_answer FROM telephony.kamailio_dial WHERE business_id=${businessId} ORDER BY number`;
        expect(rows.map((row) => [row.number, row.username === "", row.forward_no_answer])).toEqual(
          [
            ["101", false, 1],
            ["102", false, 0],
            ["200", true, 0],
            ["300", true, 0],
          ],
        );
      });
    } finally {
      await adapter.end();
    }

    const dialplan = async (params: Record<string, string>) =>
      (
        await fetch(`${required(urls, "telephony")}/internal/freeswitch/xml`, {
          method: "POST",
          headers: {
            authorization: `Basic ${Buffer.from(`freeswitch:${internalToken}`).toString("base64")}`,
            "content-type": "application/x-www-form-urlencoded",
          },
          body: new URLSearchParams({ section: "dialplan", ...params }),
        })
      ).text();
    const business = `business_${businessId}`;
    const diverted = {
      "Caller-Context": "public",
      "Caller-Destination-Number": "101",
      "variable_sip_h_X-PBX-Business": businessId,
      "variable_sip_h_X-PBX-Reason": "noanswer",
    };
    expect(await dialplan(diverted)).toContain(`data="200 XML ${business}"`);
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
      "Caller-Destination-Number": "200",
    });
    expect(ringing).toContain("sofia/internal/101@127.0.0.1:5060,");
    expect(ringing).toContain("sofia/internal/102@127.0.0.1:5060");
    expect(
      await dialplan({
        "Caller-Context": business,
        "Caller-Destination-Number": `ivr_${menuId}_result`,
        variable_pbx_digit: "1",
      }),
    ).toContain(`data="200 XML ${business}"`);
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

    expect((await post(`/api/v1/call-features/${groupId}`, {}, "DELETE")).status).toBe(200);
    await eventually(async () =>
      expect(
        await dialplan({ "Caller-Context": business, "Caller-Destination-Number": "200" }),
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
      await dialplan({ "Caller-Context": business, "Caller-Destination-Number": "200" }),
    ).toContain("not found");
    expect(
      await dialplan({
        "Caller-Context": business,
        "Caller-Destination-Number": `feature_${groupId}`,
      }),
    ).toContain("not found");
  });

  test("restricts the SIP database adapter to enabled projected credentials", async () => {
    const owner = await signup("sip-adapter@example.test");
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
        (
          await request("pbx", `/api/v1/extensions/${extension.id}`, {
            method: "PATCH",
            token: owner.token,
            data: { enabled: false },
          })
        ).status,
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
    expect((await xmlRequest(basic("freeswitch", "wrong-password"))).status).toBe(401);
    expect((await xmlRequest(basic("other", internalToken))).status).toBe(401);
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
    expect(await sql`SELECT count(*)::int AS count FROM telephony.cdr_receipts`).toMatchObject([
      { count: 2 },
    ]);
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

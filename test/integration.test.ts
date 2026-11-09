import { beforeAll, afterAll, afterEach, describe, expect, test, vi } from "vitest";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { RabbitMQContainer, type StartedRabbitMQContainer } from "@testcontainers/rabbitmq";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import { readFile } from "node:fs/promises";
import { createServer } from "node:net";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import postgres from "postgres";
import { sipHa1 } from "../packages/runtime/src/auth.ts";

const run = promisify(execFile);
const internalToken = "integration-only-internal-token";
const services = ["identity", "pbx", "telephony", "calls-media"] as const;
const roles = ["pbx_identity", "pbx_configuration", "pbx_telephony", "pbx_calls_media"];
const processes: ChildProcess[] = [];
const running = new Map<string, ChildProcess>();
const commands = new Map<string, { entry: string; env: NodeJS.ProcessEnv }>();
const urls: Record<string, string> = {};
const databases: Record<string, string> = {};
let pg: StartedPostgreSqlContainer;
let rabbit: StartedRabbitMQContainer;
let sql: ReturnType<typeof postgres>;
const logs: string[] = [];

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

async function startService(name: string) {
  const { entry, env } = commands.get(name)!;
  const child = spawn(process.execPath, [entry], { env, stdio: ["ignore", "pipe", "pipe"] });
  processes.push(child);
  running.set(name, child);
  child.stdout?.on("data", (chunk) => logs.push(`${name}: ${chunk}`));
  child.stderr?.on("data", (chunk) => logs.push(`${name}: ${chunk}`));
  try {
    await eventually(async () => expect((await fetch(`${urls[name]}/readyz`)).status).toBe(200));
  } catch (error) {
    throw new Error(`${name} failed to start:\n${logs.join("")}`, { cause: error });
  }
}

async function request(
  service: string,
  path: string,
  options: {
    method?: string;
    token?: string;
    data?: unknown;
    headers?: Record<string, string>;
  } = {},
) {
  return fetch(`${urls[service]}${path}`, {
    method: options.method ?? (options.data ? "POST" : "GET"),
    headers: {
      ...(options.data ? { "content-type": "application/json" } : {}),
      ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
      ...options.headers,
    },
    body: options.data ? JSON.stringify(options.data) : undefined,
  });
}

async function signup(email: string) {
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
  return response.json() as Promise<{
    token: string;
    actor: { userId: string; businessId: string };
  }>;
}

beforeAll(async () => {
  await run("pnpm", ["build"]);
  [pg, rabbit] = await Promise.all([
    new PostgreSqlContainer("postgres:18-alpine").withDatabase("pbx").start(),
    new RabbitMQContainer("rabbitmq:4.2-alpine").start(),
  ]);
  sql = postgres(pg.getConnectionUri(), { max: 1 });
  await sql.unsafe(await readFile("scripts/bootstrap.sql", "utf8"));
  for (const [i, name] of services.entries()) {
    await sql.unsafe(`ALTER ROLE ${roles[i]} PASSWORD 'integration-only-password'`);
    const url = new URL(pg.getConnectionUri());
    url.username = roles[i];
    url.password = "integration-only-password";
    databases[name] = url.toString();
    const port = await freePort();
    urls[name] = `http://127.0.0.1:${port}`;
  }
  for (const name of [...services, "web"]) {
    if (name === "web") urls.web = `http://127.0.0.1:${await freePort()}`;
    const entry =
      name === "web" ? "apps/web/dist/src/main.mjs" : `services/${name}/dist/src/main.mjs`;
    const env = {
      ...process.env,
      DATABASE_URL: databases[name],
      AMQP_URL: rabbit.getAmqpUrl(),
      INTERNAL_TOKEN: internalToken,
      IDENTITY_URL: urls.identity,
      PUBLIC_ORIGIN: "http://localhost:5173",
      SIP_REALM: "sip.example.test",
      SIP_WS_URL: "wss://sip.example.test:8443",
      PORT: new URL(urls[name]).port,
    };
    if (name !== "web") {
      await run(process.execPath, [entry, "--migrate"], { env });
      // Re-running migrations is a supported deployment operation.
      await run(process.execPath, [entry, "--migrate"], { env });
    }
    commands.set(name, { entry, env });
    await startService(name);
  }
}, 120_000);

afterAll(async () => {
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
});

describe("deployed workspace slice", () => {
  test("publishes OpenAPI 3.1 and a Vite-built frontend", async () => {
    const response = await fetch(`${urls.web}/openapi.json`);
    const spec = await response.json();
    expect(spec.openapi).toMatch(/^3\.1\./);
    expect(spec.paths["/auth/login"].post.description).toBeTruthy();
    expect(spec.paths["/extensions"].post).toBeDefined();
    const html = await (await fetch(urls.web)).text();
    expect(html).toContain("/assets/");
    expect(html).toContain('data-testid="login-email"');
    const asset = html.match(/src="([^"]+\.js)"/)!;
    expect((await fetch(`${urls.web}${asset[1]}`)).status).toBe(200);
  });

  test("session login, member assignment, RabbitMQ projection, secret bootstrap, and disable propagation", async () => {
    const admin = await signup("admin@example.test");
    const other = await signup("other@example.test");
    const createdMember = await request("identity", "/api/v1/users", {
      token: admin.token,
      data: { name: "Member", email: "member@example.test", password: "member-test-password" },
    });
    expect(createdMember.status).toBe(201);
    const member = await createdMember.json();
    const loginResponse = await request("identity", "/api/v1/auth/login", {
      data: { email: "member@example.test", password: "member-test-password" },
    });
    expect(loginResponse.status).toBe(200);
    const login = await loginResponse.json();
    const created = await request("pbx", "/api/v1/extensions", {
      token: admin.token,
      data: { number: "101", displayName: "Member <phone>", assignedUserId: member.id },
    });
    expect(created.status).toBe(201);
    const extension = await created.json();
    expect(extension.sipPassword).toBeTruthy();
    expect(extension.sipHa1).toBeUndefined();
    const listing = await (
      await request("pbx", "/api/v1/extensions", { token: admin.token })
    ).json();
    expect(listing[0].sipPassword).toBeUndefined();
    expect(listing[0].sipHa1).toBeUndefined();
    const bootstrapResponse = await request("pbx", "/api/v1/me/softphone", { token: login.token });
    expect(bootstrapResponse.headers.get("cache-control")).toBe("no-store");
    const bootstrap = await bootstrapResponse.json();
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
      expect((await response.json()).revision).toBe(1);
    });
    const xmlRequest = () =>
      fetch(`${urls.telephony}/internal/freeswitch/xml`, {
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

  test("CDR acknowledgement is durable, every external leg is retained, retries deduplicate, and history searches/page correctly", async () => {
    const admin = await signup("calls@example.test");
    const sessionId = randomUUID();
    const legs = [randomUUID(), randomUUID()];
    const consumer = running.get("calls-media")!;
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
        expect((await response.json()).stored).toBe(attempt === 0);
      }
    }
    await startService("calls-media");
    await eventually(async () => {
      const response = await request("calls-media", "/api/v1/calls?q=201555&direction=outgoing", {
        token: admin.token,
      });
      expect(response.status).toBe(200);
      const result = await response.json();
      expect(result.items).toHaveLength(2);
      expect(result.items[0].chargeCents).toBeNull();
      expect(result.items[0].external).toBe(true);
    });
    const first = await (
      await request("calls-media", "/api/v1/calls?limit=1", { token: admin.token })
    ).json();
    expect(first.nextCursor).toBeTruthy();
    const second = await (
      await request("calls-media", `/api/v1/calls?limit=1&cursor=${first.nextCursor}`, {
        token: admin.token,
      })
    ).json();
    expect(second.items).toHaveLength(1);
    expect(second.items[0].id).not.toBe(first.items[0].id);
    expect(second.nextCursor).toBeNull();
    expect((await sql`SELECT count(*)::int AS count FROM telephony.cdr_receipts`)[0].count).toBe(2);
  });

  test("database roles cannot read other modules' tables", async () => {
    const identity = postgres(databases.identity);
    try {
      await expect(identity`SELECT * FROM pbx.extensions`).rejects.toMatchObject({ code: "42501" });
    } finally {
      await identity.end();
    }
  });

  test("cross-site and form-based authenticated mutations are rejected", async () => {
    expect(
      (
        await request("identity", "/api/v1/auth/login", {
          data: { email: "a@example.test", password: "password" },
          headers: { origin: "https://attacker.test" },
        })
      ).status,
    ).toBe(403);
    const response = await fetch(`${urls.identity}/api/v1/auth/logout`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "",
    });
    expect(response.status).toBe(415);
  });
});

import { beforeAll, afterAll, afterEach, describe, expect, test, vi } from "vitest";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { RabbitMQContainer, type StartedRabbitMQContainer } from "@testcontainers/rabbitmq";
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
import { sipHa1 } from "../packages/runtime/src/auth.ts";
import type { PublicApiOutputs } from "../packages/contracts/src/api.ts";

const run = promisify(execFile);
const internalToken = "integration-only-internal-token";
const services = ["identity", "pbx", "telephony", "calls-media"] as const;
type Service = (typeof services)[number];
type Application = Service | "web";
const roles: Record<Service, string> = {
  identity: "pbx_identity",
  pbx: "pbx_configuration",
  telephony: "pbx_telephony",
  "calls-media": "pbx_calls_media",
};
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
let developmentUrl: string;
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
  return response.json() as Promise<PublicApiOutputs["auth"]["signup"]>;
}

beforeAll(async () => {
  await run("pnpm", ["build"]);
  // Run only deployment artifacts, without access to workspace node_modules.
  deployed = await mkdtemp(join(tmpdir(), "pbx-integration-"));
  [pg, rabbit] = await Promise.all([
    new PostgreSqlContainer("postgres:18-alpine").withDatabase("pbx").start(),
    new RabbitMQContainer("rabbitmq:4.2-alpine").start(),
  ]);
  sql = postgres(pg.getConnectionUri(), { max: 1 });
  const ingressPort = await freePort();
  origin = `http://127.0.0.1:${ingressPort}`;
  await sql.unsafe(await readFile("scripts/bootstrap.sql", "utf8"));
  for (const name of services) {
    await sql.unsafe(`ALTER ROLE ${roles[name]} PASSWORD 'integration-only-password'`);
    const url = new URL(pg.getConnectionUri());
    url.username = roles[name];
    url.password = "integration-only-password";
    databases.set(name, url.toString());
    const port = await freePort();
    urls.set(name, `http://127.0.0.1:${port}`);
  }
  for (const name of [...services, "web"] as const) {
    if (name === "web") urls.set("web", `http://127.0.0.1:${await freePort()}`);
    const directory = join(deployed, name);
    await cp(name === "web" ? "apps/web/dist" : `services/${name}/dist`, directory, {
      recursive: true,
    });
    const entry = join(directory, "main.mjs");
    const env = {
      ...process.env,
      ...(name !== "web" ? { DATABASE_URL: required(databases, name) } : {}),
      AMQP_URL: rabbit.getAmqpUrl(),
      INTERNAL_TOKEN: internalToken,
      IDENTITY_URL: required(urls, "identity"),
      PUBLIC_ORIGIN: origin,
      SIP_REALM: "sip.example.test",
      SIP_WS_URL: "wss://sip.example.test:8443",
      PORT: new URL(required(urls, name)).port,
    };
    if (name !== "web") {
      await run(process.execPath, [entry, "--migrate"], { env });
      // Re-running migrations is a supported deployment operation.
      await run(process.execPath, [entry, "--migrate"], { env });
    }
    commands.set(name, { entry, env });
    await startService(name);
  }
  const developmentPort = await freePort();
  developmentUrl = `http://127.0.0.1:${developmentPort}`;
  const development = spawn(
    process.execPath,
    [
      join(process.cwd(), "node_modules/vite/bin/vite.js"),
      "--host",
      "127.0.0.1",
      "--port",
      String(developmentPort),
      "--strictPort",
    ],
    {
      cwd: "apps/web",
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  processes.push(development);
  development.stdout?.on("data", (chunk) => logs.push(`vite: ${chunk}`));
  development.stderr?.on("data", (chunk) => logs.push(`vite: ${chunk}`));
  await eventually(async () => expect((await fetch(developmentUrl)).status).toBe(200));
  // A test-only same-origin ingress, matching the production API ownership routes.
  ingress = createHttpServer((request, response) => {
    const path = request.url ?? "/";
    const owner: Application = /^\/api\/v1\/(auth|users)(?:\/|\?|$)/.test(path)
      ? "identity"
      : /^\/api\/v1\/(extensions|me\/softphone)(?:\/|\?|$)/.test(path)
        ? "pbx"
        : /^\/api\/v1\/calls(?:\/|\?|$)/.test(path)
          ? "calls-media"
          : "web";
    const target =
      owner === "web" && request.headers["x-pbx-test-development"] === "true"
        ? developmentUrl
        : required(urls, owner);
    const upstream = proxyRequest(
      new URL(path, target),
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
  test("publishes OpenAPI 3.1 and a Vite-built frontend", async () => {
    const response = await request("web", "/openapi.json");
    const spec = (await response.json()) as {
      openapi: string;
      paths: Record<string, { post?: { description?: string } }>;
    };
    expect(spec.openapi).toMatch(/^3\.1\./);
    expect(spec.paths["/auth/login"]?.post?.description).toBeTruthy();
    expect(spec.paths["/extensions"]?.post).toBeDefined();
    const html = await (await request("web", "/")).text();
    expect(html).toContain("/assets/");
    expect(html).toContain('id="root"');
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
      expect(await page.evaluate(() => ({ ...localStorage }))).toEqual({});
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
      await page.getByRole("heading", { name: "Dashboard", exact: true }).waitFor();
      await page.getByRole("link", { name: "Members", exact: true }).click();
      await page.getByLabel("Name", { exact: true }).fill("React Member");
      await page.getByLabel("Email", { exact: true }).fill("react-member@example.test");
      await page.getByLabel("Initial password", { exact: true }).fill("react-member-password");
      await page.getByRole("button", { name: "Create member", exact: true }).click();
      await page.getByText("React Member (react-member@example.test)", { exact: true }).waitFor();
      await page.getByRole("link", { name: "Extensions", exact: true }).click();
      await page.getByLabel("Number", { exact: true }).fill("301");
      await page.getByLabel("Display name", { exact: true }).fill("React phone");
      await page.getByLabel("Assign to", { exact: true }).selectOption({ label: "React Member" });
      await page.getByRole("button", { name: "Create extension", exact: true }).click();
      const credentials = page.getByTestId("extension-credentials");
      await credentials.waitFor();
      expect(await credentials.innerText()).toContain("Password:");
      await page.getByText("301 — React phone", { exact: true }).waitFor();
      await page.getByRole("link", { name: "Call history", exact: true }).click();
      await page.getByRole("heading", { name: "Call history", exact: true }).waitFor();
      await page.getByLabel("Phone number", { exact: true }).fill("201555");
      await page.getByRole("button", { name: "Search", exact: true }).click();
      await expect.poll(() => new URL(page.url()).searchParams.has("q")).toBe(true);
      await page.reload();
      expect(await page.getByLabel("Phone number", { exact: true }).inputValue()).toBe("201555");
      await page.getByRole("link", { name: "Extensions", exact: true }).click();
      await page.getByText("301 — React phone", { exact: true }).waitFor();
      expect(await credentials.count()).toBe(0);
      expect(await page.evaluate(() => ({ ...localStorage }))).toEqual({});
      await page.getByRole("button", { name: "Log out", exact: true }).click();
      await page.getByTestId("login-email").fill("react-member@example.test");
      await page.getByTestId("login-password").fill("react-member-password");
      await page.getByTestId("login-submit").click();
      await page.getByRole("heading", { name: "Dashboard", exact: true }).waitFor();
      expect(await page.getByRole("link", { name: "Members", exact: true }).count()).toBe(0);
      await page.goto(`${origin}/members`);
      await page.getByRole("heading", { name: "Dashboard", exact: true }).waitFor();
    } finally {
      await browser.close();
    }
  });

  test.each(["production", "development"])(
    "softphone registration survives navigation and unregisters on logout (%s)",
    async (mode) => {
      const email = `browser-phone-${mode}@example.test`;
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
        if (mode === "development")
          await page.setExtraHTTPHeaders({ "x-pbx-test-development": "true" });
        let connections = 0;
        let registrations = 0;
        let unregistrations = 0;
        // Only the external SIP transport is simulated; SIP.js and HTTP services are real.
        await page.routeWebSocket("wss://sip.example.test:8443/**", (socket) => {
          connections++;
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
            else registrations++;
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
        for (const id of [
          "softphone-call",
          "softphone-answer",
          "softphone-hangup",
          "softphone-hold",
          "softphone-transfer-blind",
          "softphone-transfer-attended",
          "softphone-transfer-complete",
          "softphone-dtmf-star",
          "softphone-dtmf-hash",
        ]) {
          expect(await page.getByTestId(id).count()).toBe(1);
        }
        for (const name of ["Members", "Extensions", "Call history", "Dashboard"]) {
          await page.getByRole("link", { name, exact: true }).click();
          await page.getByRole("heading", { name, exact: true }).waitFor();
          await page.getByRole("status").filter({ hasText: "Registered" }).waitFor();
        }
        expect(connections).toBe(1);
        expect(registrations).toBe(1);
        await page.getByRole("button", { name: "Log out", exact: true }).click();
        await page.getByTestId("login-email").waitFor();
        await expect.poll(() => unregistrations).toBe(1);
      } finally {
        await browser.close();
      }
    },
  );

  test("logout aborts an unfinished softphone bootstrap before it can open a socket", async () => {
    await signup("browser-abort@example.test");
    const browser = await chromium.launch({ headless: true });
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const finished = Promise.withResolvers<void>();
    try {
      const page = await browser.newPage();
      page.setDefaultTimeout(5000);
      let aborted = false;
      let sockets = 0;
      page.on("websocket", () => sockets++);
      page.on("requestfailed", (request) => {
        if (new URL(request.url()).pathname === "/api/v1/me/softphone") aborted = true;
      });
      await page.route("**/api/v1/me/softphone", async (route) => {
        entered.resolve();
        await release.promise;
        try {
          await route.continue();
        } catch {
          /* The request was cancelled on logout. */
        } finally {
          finished.resolve();
        }
      });
      await page.context().request.post(`${origin}/api/v1/auth/login`, {
        data: { email: "browser-abort@example.test", password: "a-secure-test-password" },
      });
      await page.goto(`${origin}/`);
      await entered.promise;
      await page.getByRole("button", { name: "Log out", exact: true }).click();
      await page.getByTestId("login-email").waitFor();
      await expect.poll(() => aborted).toBe(true);
      release.resolve();
      await finished.promise;
      expect(sockets).toBe(0);
    } finally {
      release.resolve();
      await browser.close();
    }
  });

  test("switching businesses in the same browser clears the previous user's query data", async () => {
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
      await page.getByText("501 — First business only", { exact: true }).waitFor();
      await page.getByRole("button", { name: "Log out", exact: true }).click();
      await page.getByTestId("login-email").fill("browser-second@example.test");
      await page.getByTestId("login-password").fill("a-secure-test-password");
      await page.getByTestId("login-submit").click();
      await page.getByRole("heading", { name: "Dashboard", exact: true }).waitFor();
      await page.getByRole("link", { name: "Extensions", exact: true }).click();
      await page.getByText("No extensions yet.", { exact: true }).waitFor();
      expect(await page.getByText("501 — First business only", { exact: true }).count()).toBe(0);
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

  test("CDR acknowledgement is durable, every external leg is retained, retries deduplicate, and history searches/page correctly", async () => {
    const admin = await signup("calls@example.test");
    const sessionId = randomUUID();
    const legs = [randomUUID(), randomUUID()];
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
    expect(await sql`SELECT count(*)::int AS count FROM telephony.cdr_receipts`).toMatchObject([
      { count: 2 },
    ]);
  });

  test("database roles cannot read other modules' tables", async () => {
    const identity = postgres(required(databases, "identity"));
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
    const response = await fetch(`${required(urls, "identity")}/api/v1/auth/logout`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "",
    });
    expect(response.status).toBe(415);
  });
});

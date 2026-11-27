import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ORPCError, os } from "@orpc/server";
import { DrizzleQueryError } from "drizzle-orm";
import pino from "pino";
import { z } from "zod";
import { createApp, databaseErrors, mountApi, requireInternal } from "../src/http.ts";
import { logger } from "../src/log.ts";

beforeEach(() => vi.stubEnv("PUBLIC_ORIGIN", "https://pbx.example.test"));
afterEach(() => vi.unstubAllEnvs());
test("oversized streaming uploads cancel their source before releasing admission", async () => {
  const app = fixture();
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    pull(c) {
      c.enqueue(new Uint8Array(1024 * 1024));
    },
    cancel() {
      cancelled = true;
    },
  });
  const init: RequestInit = {
    method: "POST",
    headers: { "content-type": "audio/wav" },
    body,
    duplex: "half",
  };
  expect((await app.request(new Request(`http://localhost${path}`, init))).status).toBe(413);
  expect(cancelled).toBe(true);
});
const path = "/api/v1/audio-assets";
function fixture(authorize = async () => {}) {
  vi.stubEnv("PUBLIC_ORIGIN", "https://pbx.example");
  const app = createApp({ [path]: 3 * 1024 * 1024 }, authorize);
  app.post(path, async (c) => {
    await c.req.arrayBuffer();
    return c.json({ ok: true }, 201);
  });
  app.post("/api/v1/other", (c) => c.json({ ok: true }));
  return app;
}

test("listed WAV POST accepts its cap and MIME parameters without Origin for Bearer clients", async () => {
  const app = fixture();
  expect(
    (
      await app.request(path, {
        method: "POST",
        headers: { "content-type": "audio/wav; charset=binary", authorization: "Bearer test" },
        body: new Uint8Array(3 * 1024 * 1024),
      })
    ).status,
  ).toBe(201);
});
test("WAV uploads with MIME parameters pass oRPC file validation", async () => {
  vi.stubEnv("PUBLIC_ORIGIN", "https://pbx.example");
  const app = createApp({ [path]: 1024 }, async () => {});
  mountApi(
    app,
    os.router({
      upload: os
        .route({ method: "POST", path: "/audio-assets", inputStructure: "detailed" })
        .input(z.object({ body: z.file().mime("audio/wav") }))
        .handler(() => ({ ok: true })),
    }),
  );
  const response = await app.request(path, {
    method: "POST",
    headers: { "content-type": "audio/wav; charset=binary" },
    body: "wav",
  });
  expect(response.status).toBe(200);
});
test("listed upload rejects known and chunked oversize and releases admission", async () => {
  const app = fixture();
  for (const headers of [{ "content-length": String(4 * 1024 * 1024) }, {}]) {
    expect(
      (
        await app.request(path, {
          method: "POST",
          headers: { "content-type": "audio/wav", ...headers },
          body: new Uint8Array(4 * 1024 * 1024),
        })
      ).status,
    ).toBe(413);
  }
  expect(
    (
      await app.request(path, {
        method: "POST",
        headers: { "content-type": "audio/wav" },
        body: "wav",
      })
    ).status,
  ).toBe(201);
});
test("unlisted paths retain JSON-only mutations and the 1 MiB cap", async () => {
  const app = fixture();
  expect(
    (
      await app.request("/api/v1/other", {
        method: "POST",
        headers: { "content-type": "audio/wav" },
        body: "wav",
      })
    ).status,
  ).toBe(415);
  expect(
    (
      await app.request("/api/v1/other", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: new Uint8Array(1.5 * 1024 * 1024),
      })
    ).status,
  ).toBe(413);
});
test("upload rejects cross-site origins and HTML form content types", async () => {
  const app = fixture();
  expect(
    (
      await app.request(path, {
        method: "POST",
        headers: { "content-type": "audio/wav", origin: "https://evil.example" },
        body: "wav",
      })
    ).status,
  ).toBe(403);
  for (const type of [
    "text/plain",
    "multipart/form-data",
    "application/x-www-form-urlencoded",
    "application/octet-stream",
    "application/json",
  ])
    expect(
      (await app.request(path, { method: "POST", headers: { "content-type": type }, body: "wav" }))
        .status,
    ).toBe(415);
});
test("authentication precedes buffering even for large upload bodies", async () => {
  const app = fixture(async () => {
    throw new ORPCError("UNAUTHORIZED");
  });
  expect(
    (
      await app.request(path, {
        method: "POST",
        headers: { "content-type": "audio/wav" },
        body: new Uint8Array(4 * 1024 * 1024),
      })
    ).status,
  ).toBe(401);
});
test("uploads run one at a time per process, queueing behind each other, and failures release the slot", async () => {
  const app = fixture();
  let release!: () => void;
  let entered!: () => void;
  const entry = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  const other = createApp({ [path]: 100 }, async () => {});
  other.post(path, async () => {
    entered();
    await wait;
    throw new ORPCError("BAD_REQUEST");
  });
  const first = other.request(path, {
    method: "POST",
    headers: { "content-type": "audio/wav" },
    body: "wav",
  });
  await entry;
  let secondDone = false;
  const second = Promise.resolve(
    app.request(path, {
      method: "POST",
      headers: { "content-type": "audio/wav" },
      body: "wav",
    }),
  ).finally(() => {
    secondDone = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(secondDone).toBe(false);
  release();
  expect((await first).status).toBe(400);
  expect((await second).status).toBe(201);
});

function jsonApp() {
  return createApp().on(["POST", "DELETE"], "/api/v1/action", (c) => c.json({ ok: true }));
}

test.each(["POST", "DELETE"])("bodyless %s accepts a missing Content-Type", async (method) => {
  for (const body of [null, new Uint8Array()]) {
    const response = await jsonApp().request("/api/v1/action", { method, body });
    expect(response.status).toBe(200);
  }
});

test("a request body still requires application/json", async () => {
  expect(
    (await jsonApp().request("/api/v1/action", { method: "POST", body: new Uint8Array([1]) }))
      .status,
  ).toBe(415);
  expect(
    (
      await jsonApp().request("/api/v1/action", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      })
    ).status,
  ).toBe(200);
});

test.each(["text/plain", "application/x-www-form-urlencoded", "multipart/form-data"])(
  "bodyless form-compatible Content-Type %s remains rejected",
  async (contentType) => {
    expect(
      (
        await jsonApp().request("/api/v1/action", {
          method: "POST",
          headers: { "content-type": contentType },
        })
      ).status,
    ).toBe(415);
  },
);

test.each(["POST", "DELETE"])("bodyless %s still checks the request origin", async (method) => {
  expect(
    (
      await jsonApp().request("/api/v1/action", {
        method,
        headers: { origin: "https://attacker.test" },
      })
    ).status,
  ).toBe(403);
  expect(
    (
      await jsonApp().request("/api/v1/action", {
        method,
        headers: { origin: "https://pbx.example.test" },
      })
    ).status,
  ).toBe(200);
});

test("a body without Content-Type still obeys the request size limit", async () => {
  expect(
    (
      await jsonApp().request("/api/v1/action", {
        method: "POST",
        body: new Uint8Array(1024 * 1024 + 1),
      })
    ).status,
  ).toBe(413);
});

test("internal routes accept the token as Bearer or as FreeSWITCH Basic credentials", () => {
  vi.stubEnv("INTERNAL_TOKEN", "secret");
  const auth = (value: string) => () => requireInternal(new Headers({ authorization: value }));
  const basic = (user: string, token: string) =>
    `Basic ${Buffer.from(`${user}:${token}`).toString("base64")}`;
  expect(auth("Bearer secret")).not.toThrow();
  expect(auth(basic("freeswitch", "secret"))).not.toThrow();
  expect(auth(basic("other", "secret"))).toThrow();
  expect(auth(basic("freeswitch", "wrong"))).toThrow();
  expect(auth("Bearer wrong")).toThrow();
});
test("unexpected procedure errors are logged and expected client errors are not", async () => {
  const log = vi.spyOn(logger, "error").mockImplementation(() => {});
  const app = createApp();
  mountApi(
    app,
    os.router({
      broken: os.route({ path: "/broken" }).handler(() => {
        throw new Error("boom");
      }),
      missing: os.route({ path: "/missing" }).handler(() => {
        throw new ORPCError("NOT_FOUND");
      }),
    }),
  );
  expect((await app.request("/api/v1/missing", { method: "POST" })).status).toBe(404);
  expect(log).not.toHaveBeenCalled();
  expect((await app.request("/api/v1/broken", { method: "POST" })).status).toBe(500);
  expect(log).toHaveBeenCalledWith(
    { err: expect.objectContaining({ message: "boom" }), path: "broken" },
    "procedure_failed",
  );
  log.mockRestore();
});
test("a lock wait that times out answers 503 and a duplicate key answers 409", async () => {
  const log = vi.spyOn(logger, "error").mockImplementation(() => {});
  const failing = (code: string) =>
    os.use(databaseErrors).handler(() => {
      throw new DrizzleQueryError("select 1", [], Object.assign(new Error(), { code }));
    });
  const app = createApp();
  mountApi(
    app,
    os.router({
      locked: failing("55P03").route({ path: "/locked" }),
      duplicate: failing("23505").route({ path: "/duplicate" }),
    }),
  );
  expect((await app.request("/api/v1/locked", { method: "POST" })).status).toBe(503);
  expect((await app.request("/api/v1/duplicate", { method: "POST" })).status).toBe(409);
  log.mockRestore();
});
test("database errors are logged without bound query parameters or row values", () => {
  const lines: string[] = [];
  const stream = (logger as unknown as Record<symbol, { write(line: string): boolean }>)[
    pino.symbols.streamSym
  ]!;
  const write = vi.spyOn(stream, "write").mockImplementation((line) => (lines.push(line), true));
  const cause = Object.assign(new Error("duplicate key"), {
    code: "23505",
    detail: "Key (email)=(a@b.c)",
  });
  logger.error(
    { err: new DrizzleQueryError("insert into t values ($1)", ["hunter2"], cause) },
    "query_failed",
  );
  write.mockRestore();
  const logged = lines.join("");
  expect(logged).toContain("Failed query: insert into t values ($1)");
  expect(logged).not.toContain("hunter2");
  expect(logged).not.toContain("a@b.c");
});

test("read-only view sessions can read and log out but cannot change anything", async () => {
  const app = fixture();
  app.get("/api/v1/other", (c) => c.json({ ok: true }));
  app.post("/api/v1/auth/logout", (c) => c.json({ ok: true }));
  const send = (method: string, url: string, authorization: string) =>
    app.request(url, {
      method,
      headers: { authorization, "content-type": "application/json" },
      body: method === "GET" ? null : "{}",
    });
  expect((await send("GET", "/api/v1/other", "Bearer view.token")).status).toBe(200);
  expect((await send("POST", "/api/v1/other", "Bearer view.token")).status).toBe(403);
  expect((await send("POST", "/api/v1/auth/logout", "Bearer view.token")).status).toBe(200);
  expect((await send("POST", "/api/v1/other", "Bearer regular")).status).toBe(200);
  const upload = await app.request(path, {
    method: "POST",
    headers: { cookie: "pbx_session=view.token", "content-type": "audio/wav" },
    body: new Uint8Array(8),
  });
  expect(upload.status).toBe(403);
});

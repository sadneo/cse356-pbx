import { afterEach, expect, test, vi } from "vitest";
import { ORPCError, os } from "@orpc/server";
import { z } from "zod";
import { createApp, mountApi } from "../src/http.ts";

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
  const app = createApp(undefined, { [path]: 3 * 1024 * 1024 }, authorize);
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
  const app = createApp(undefined, { [path]: 1024 }, async () => {});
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
test("one upload per process is admitted through the complete pipeline and failures release it", async () => {
  const app = fixture();
  let release!: () => void;
  let entered!: () => void;
  const entry = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  const other = createApp(undefined, { [path]: 100 }, async () => {});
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
  const busy = await app.request(path, {
    method: "POST",
    headers: { "content-type": "audio/wav" },
    body: "wav",
  });
  expect(busy.status).toBe(503);
  expect(busy.headers.get("retry-after")).toBeTruthy();
  release();
  expect((await first).status).toBe(400);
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

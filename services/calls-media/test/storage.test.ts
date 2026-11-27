import { afterEach, expect, test, vi } from "vitest";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { objectStore } from "../src/storage.ts";

afterEach(() => vi.unstubAllEnvs());
test("missing storage settings are lazy and fail audio with a redacted 503", async () => {
  for (const key of [
    "S3_ENDPOINT",
    "S3_REGION",
    "S3_BUCKET",
    "S3_ACCESS_KEY_ID",
    "S3_SECRET_ACCESS_KEY",
  ])
    vi.stubEnv(key, "");
  const store = objectStore();
  for (const operation of [
    () => store.get("test"),
    () => store.put("test", new Blob([]).stream()),
    () => store.remove("test"),
  ])
    await expect(operation()).rejects.toMatchObject({
      status: 503,
      message: "Audio storage unavailable",
    });
});

test("a download keeps streaming after the response timeout", async () => {
  const chunks = 5;
  const server = createServer((request, response) => {
    response.writeHead(200, { "content-length": String(chunks), "content-type": "audio/wav" });
    if (!request.url?.startsWith("/audio/slow.wav")) return void response.end("x".repeat(chunks));
    let sent = 0;
    const timer = setInterval(() => {
      response.write("x");
      if (++sent === chunks) {
        clearInterval(timer);
        response.end();
      }
    }, 300);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  for (const [key, value] of Object.entries({
    S3_ENDPOINT: `http://127.0.0.1:${port}`,
    S3_REGION: "garage",
    S3_BUCKET: "audio",
    S3_ACCESS_KEY_ID: "key",
    S3_SECRET_ACCESS_KEY: "secret",
  }))
    vi.stubEnv(key, value);
  try {
    const store = objectStore({ responseTimeoutMs: 500 });
    // The client's first request loads SDK modules, which can outlast the timeout on a busy runner.
    await new Response((await store.get("warm.wav"))!.body).text();
    const object = await store.get("slow.wav");
    expect(await new Response(object!.body).text()).toBe("x".repeat(chunks));
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

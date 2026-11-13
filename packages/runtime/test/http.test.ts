import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createApp } from "../src/http.ts";

beforeEach(() => vi.stubEnv("PUBLIC_ORIGIN", "https://pbx.example.test"));
afterEach(() => vi.unstubAllEnvs());

function app() {
  return createApp().on(["POST", "DELETE"], "/api/v1/action", (c) => c.json({ ok: true }));
}

test.each(["POST", "DELETE"])("bodyless %s accepts a missing Content-Type", async (method) => {
  for (const body of [null, new Uint8Array()]) {
    const response = await app().request("/api/v1/action", { method, body });
    expect(response.status).toBe(200);
  }
});

test("a request body still requires application/json", async () => {
  expect(
    (await app().request("/api/v1/action", { method: "POST", body: new Uint8Array([1]) })).status,
  ).toBe(415);
  expect(
    (
      await app().request("/api/v1/action", {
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
        await app().request("/api/v1/action", {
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
      await app().request("/api/v1/action", {
        method,
        headers: { origin: "https://attacker.test" },
      })
    ).status,
  ).toBe(403);
  expect(
    (
      await app().request("/api/v1/action", {
        method,
        headers: { origin: "https://pbx.example.test" },
      })
    ).status,
  ).toBe(200);
});

test("a body without Content-Type still obeys the request size limit", async () => {
  expect(
    (
      await app().request("/api/v1/action", {
        method: "POST",
        body: new Uint8Array(1024 * 1024 + 1),
      })
    ).status,
  ).toBe(413);
});

import assert from "node:assert/strict";
import test from "node:test";

const base = process.env.BASE_URL || "http://127.0.0.1:3000";

test("serves the login page without a database", async () => {
  const page = await fetch(`${base}/login`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Log in/);
});

test("serves an uncached pod health response", async () => {
  const health = await fetch(`${base}/healthz`);
  assert.equal(health.status, 200);
  assert.equal(health.headers.get("cache-control"), "no-store");
  const body = await health.json();
  assert.equal(body.status, "ok");
  assert.equal(typeof body.hostname, "string");
  assert.ok(body.hostname.length > 0);
});

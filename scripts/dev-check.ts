import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import type { PublicApiOutputs } from "../packages/contracts/src/api.ts";

const address = new URL(
  `http://${execFileSync("docker", ["compose", "port", "vite", "5173"], { encoding: "utf8" }).trim()}`,
);
address.hostname = "localhost";
const origin = address.origin;
const request = async (path: string, status: number, init?: RequestInit) => {
  const response = await fetch(`${origin}${path}`, {
    ...init,
    signal: AbortSignal.timeout(10_000),
  });
  assert.equal(response.status, status, `${init?.method ?? "GET"} ${path}`);
  return response;
};

assert.match(await (await request("/", 200)).text(), /<title>PBX<\/title>/);
await request("/api/v1/auth/me", 401);
const spec = (await (await request("/openapi.json", 200)).json()) as { openapi: string };
assert.match(spec.openapi, /^3\.1\./);

const signup = await request("/api/v1/auth/signup", 201, {
  method: "POST",
  headers: { "content-type": "application/json", origin },
  body: JSON.stringify({
    businessName: "Local stack smoke check",
    name: "Smoke check admin",
    timezone: "America/New_York",
    email: `dev-check-${randomUUID()}@example.test`,
    password: randomUUID(),
  }),
});
const session = (await signup.json()) as PublicApiOutputs["auth"]["signup"];
const cookie = signup.headers.getSetCookie().find((value) => value.startsWith("pbx_session="));
assert.ok(cookie, "Signup must set a session cookie");
assert.match(cookie, /HttpOnly/, "Session cookie must be HttpOnly");
const headers = { cookie: cookie.split(";")[0]!, "content-type": "application/json", origin };
const actor = (await (
  await request("/api/v1/auth/me", 200, { headers })
).json()) as PublicApiOutputs["auth"]["me"];
assert.equal(actor.userId, session.actor.userId);
const members = (await (
  await request("/api/v1/users", 200, { headers })
).json()) as PublicApiOutputs["users"]["list"];
assert.ok(members.some((member) => member.id === actor.userId));
const account = (await (
  await request("/api/v1/billing/account", 200, { headers })
).json()) as PublicApiOutputs["account"];
assert.equal(account.status, "pending");
const config = (await (await request("/config.json", 200)).json()) as Record<string, unknown>;
assert.deepEqual(Object.keys(config), ["stripeJsUrl"]);

const extension = (await (
  await request("/api/v1/extensions", 201, {
    method: "POST",
    headers,
    body: JSON.stringify({
      number: "101",
      displayName: "Smoke check",
      assignedUserId: actor.userId,
    }),
  })
).json()) as PublicApiOutputs["extensions"]["create"];

const deadline = Date.now() + 15_000;
while (true) {
  const response = await fetch(`${origin}/api/v1/runtime/extensions/${extension.id}`, {
    headers,
    signal: AbortSignal.timeout(5000),
  });
  if (response.status === 200) {
    const runtime = (await response.json()) as PublicApiOutputs["runtime"]["extension"];
    assert.equal(runtime.revision, extension.revision);
    assert.equal(runtime.enabled, true);
    break;
  }
  assert.equal(response.status, 404, "Runtime projection request failed");
  assert.ok(Date.now() < deadline, "Extension did not reach the telephony runtime");
  await setTimeout(200);
}
const calls = (await (
  await request("/api/v1/calls", 200, { headers })
).json()) as PublicApiOutputs["calls"]["list"];
assert.deepEqual(calls.items, []);
await request("/api/v1/auth/logout", 200, { method: "POST", headers, body: "{}" });
await request("/api/v1/auth/me", 401, { headers });
console.log("Local stack check passed (created a smoke-test business).");

import { afterEach, expect, test, vi } from "vitest";
import { hashPassword, paidActor, requirePaid, verifyPassword } from "../src/auth.ts";

test("payment guard rejects only businesses that have not completed their first payment", async () => {
  const id = "00000000-0000-4000-8000-000000000000";
  await expect(requirePaid(id, async () => "pending")).rejects.toMatchObject({ status: 402 });
  await expect(requirePaid(id, async () => "active")).resolves.toBeUndefined();
  await expect(requirePaid(id, async () => "past_due")).resolves.toBeUndefined();
});

test("stored password hashes are independently salted and reject incorrect passwords", async () => {
  const password = "correct-horse-battery-staple";
  const hash = await hashPassword(password);
  expect(await verifyPassword(password, hash)).toBe(true);
  expect(await verifyPassword("wrong", hash)).toBe(false);
  expect(await hashPassword(password)).not.toBe(hash);
});

test.each([
  "",
  "$argon2id$v=19$m=65536,t=3,p=1",
  "$argon2id$v=19$m=65536,t=3,p=1$$tag",
  "$argon2id$v=19$m=65536,t=3,p=1$nonce$",
  "$argon2id$v=16$m=65536,t=3,p=1$nonce$tag",
  "$argon2id$v=19$m=8,t=1,p=1$nonce$tag",
  "$scrypt$v=19$m=65536,t=3,p=1$nonce$tag",
  "$argon2id$v=19$m=65536,t=3,p=1$nonce$tag$extra",
])("malformed or unsupported password hash is rejected: %s", async (hash) => {
  expect(await verifyPassword("password", hash)).toBe(false);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

test("session and payment checks are reused briefly, but failures and pending payment are not", async () => {
  vi.stubEnv("IDENTITY_URL", "http://identity");
  vi.stubEnv("BILLING_URL", "http://billing");
  vi.stubEnv("INTERNAL_TOKEN", "internal");
  const businessId = "00000000-0000-4000-8000-000000000001";
  const actor = { userId: businessId, businessId, role: "admin", name: "Ada", readOnly: false };
  const replies = { identity: [401, 200, 200], billing: ["pending", "active", "active"] };
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (request: Request) => {
    const service = new URL(request.url).host as keyof typeof replies;
    calls.push(service);
    if (service === "billing") return Response.json({ json: { status: replies.billing.shift() } });
    const status = replies.identity.shift()!;
    return status === 200
      ? Response.json({ json: actor })
      : Response.json(
          { json: { defined: false, code: "UNAUTHORIZED", status, message: "x" } },
          { status },
        );
  });
  const headers = new Headers({ authorization: "Bearer session-token" });
  // A rejected session is asked again, and an unpaid business is checked again.
  await expect(paidActor(headers)).rejects.toMatchObject({ status: 401 });
  await expect(paidActor(headers)).rejects.toMatchObject({ status: 402 });
  await expect(paidActor(headers)).resolves.toEqual(actor);
  expect(calls).toEqual(["identity", "identity", "billing", "billing"]);
  // Later answers are reused.
  await Promise.all([paidActor(headers), paidActor(headers)]);
  expect(calls).toHaveLength(4);
});

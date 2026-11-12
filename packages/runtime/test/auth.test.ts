import { expect, test } from "vitest";
import { hashPassword, requirePaid, verifyPassword } from "../src/auth.ts";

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

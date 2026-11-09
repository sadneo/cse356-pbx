import { expect, test } from "vitest";
import { hashPassword, verifyPassword } from "../src/auth.ts";

test("stored password hashes are independently salted and reject incorrect passwords", async () => {
  const password = "correct-horse-battery-staple";
  const hash = await hashPassword(password);
  expect(await verifyPassword(password, hash)).toBe(true);
  expect(await verifyPassword("wrong", hash)).toBe(false);
  expect(await hashPassword(password)).not.toBe(hash);
});

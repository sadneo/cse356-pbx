import { expect, test } from "vitest";
import { authorizeExternalLeg } from "../src/policy.ts";

test("external legs are allowed during grace and denied exactly at the debt deadline", () => {
  const deadline = new Date("2026-11-12T05:00:00Z");
  const policy = { status: "active" as const, pastDueAt: deadline };
  expect(authorizeExternalLeg(true, policy, new Date(deadline.getTime() - 1))).toEqual({
    allowed: true,
    reason: "permitted",
  });
  expect(authorizeExternalLeg(true, policy, deadline)).toEqual({
    allowed: false,
    reason: "past_due",
  });
});

test("incoming and internal legs remain permitted when billing is overdue or unavailable", () => {
  expect(authorizeExternalLeg(false, { status: "past_due", pastDueAt: null }).allowed).toBe(true);
  expect(authorizeExternalLeg(false, undefined).allowed).toBe(true);
});

test("external legs fail closed without a billing projection and recover on an active snapshot", () => {
  expect(authorizeExternalLeg(true, undefined)).toEqual({
    allowed: false,
    reason: "billing_unavailable",
  });
  expect(authorizeExternalLeg(true, { status: "past_due", pastDueAt: null }).allowed).toBe(false);
  expect(authorizeExternalLeg(true, { status: "active", pastDueAt: null }).allowed).toBe(true);
});

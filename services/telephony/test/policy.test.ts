import { expect, test } from "vitest";
import { authorizeExternalLeg, callerE164 } from "../src/policy.ts";

const external = { external: true };

test("external legs are allowed during grace and denied exactly at the debt deadline", () => {
  const deadline = new Date("2026-11-12T05:00:00Z");
  const policy = { status: "active" as const, pastDueAt: deadline };
  expect(authorizeExternalLeg(external, policy, new Date(deadline.getTime() - 1))).toEqual({
    allowed: true,
    reason: "permitted",
  });
  expect(authorizeExternalLeg(external, policy, deadline)).toEqual({
    allowed: false,
    reason: "past_due",
  });
});

test("incoming and internal legs remain permitted when billing is overdue or unavailable", () => {
  expect(
    authorizeExternalLeg({ external: false }, { status: "past_due", pastDueAt: null }).allowed,
  ).toBe(true);
  expect(authorizeExternalLeg({ external: false }, undefined).allowed).toBe(true);
});

test("external legs fail closed without a billing projection and recover on an active snapshot", () => {
  expect(authorizeExternalLeg(external, undefined)).toEqual({
    allowed: false,
    reason: "billing_unavailable",
  });
  expect(authorizeExternalLeg(external, { status: "past_due", pastDueAt: null }).allowed).toBe(
    false,
  );
  expect(authorizeExternalLeg(external, { status: "active", pastDueAt: null }).allowed).toBe(true);
});

test("international legs need the paid add-on", () => {
  const leg = { external: true, international: true };
  const policy = { status: "active" as const, pastDueAt: null };
  expect(authorizeExternalLeg(leg, policy)).toEqual({
    allowed: false,
    reason: "international_not_enabled",
  });
  expect(authorizeExternalLeg(leg, { ...policy, international: true }).allowed).toBe(true);
  expect(authorizeExternalLeg(external, policy).allowed).toBe(true);
});

test("caller IDs normalize to E.164", () => {
  expect(callerE164("+442071234567")).toBe("+442071234567");
  expect(callerE164("16315550100")).toBe("+16315550100");
  expect(callerE164("(631) 555-0100")).toBe("+16315550100");
  expect(callerE164("011442071234567")).toBe("+442071234567");
  expect(callerE164("442071234567")).toBe("+442071234567");
  expect(callerE164("anonymous")).toBeNull();
  expect(callerE164("")).toBeNull();
});

import { expect, test } from "vitest";
import { authorizeCall } from "../src/policy.ts";

const external = { external: true };

test("external legs are allowed during grace and denied exactly at the debt deadline", () => {
  const deadline = new Date("2026-11-12T05:00:00Z");
  const policy = { status: "active" as const, pastDueAt: deadline };
  expect(authorizeCall(external, policy, new Date(deadline.getTime() - 1))).toEqual({
    allowed: true,
    reason: "permitted",
    record: false,
  });
  expect(authorizeCall(external, policy, deadline)).toEqual({
    allowed: false,
    reason: "past_due",
    record: false,
  });
});

test("incoming and internal legs remain permitted when billing is overdue or unavailable", () => {
  expect(authorizeCall({ external: false }, { status: "past_due", pastDueAt: null }).allowed).toBe(
    true,
  );
  expect(authorizeCall({ external: false }, undefined).allowed).toBe(true);
});

test("external legs fail closed without a billing projection and recover on an active snapshot", () => {
  expect(authorizeCall(external, undefined)).toEqual({
    allowed: false,
    reason: "billing_unavailable",
    record: false,
  });
  expect(authorizeCall(external, { status: "past_due", pastDueAt: null }).allowed).toBe(false);
  expect(authorizeCall(external, { status: "active", pastDueAt: null }).allowed).toBe(true);
});

test("add-ons apply only until the end of their paid period", () => {
  const end = new Date("2026-11-12T05:00:00Z");
  const before = new Date(end.getTime() - 1);
  const policy = {
    status: "active" as const,
    pastDueAt: null,
    callRecordingThrough: end,
    internationalCallingThrough: end,
  };
  const international = { external: true, international: true };
  expect(authorizeCall({ external: false }, policy, before).record).toBe(true);
  expect(authorizeCall(international, policy, before)).toEqual({
    allowed: true,
    reason: "permitted",
    record: true,
  });
  expect(authorizeCall(international, policy, end)).toEqual({
    allowed: false,
    reason: "international_not_enabled",
    record: false,
  });
  expect(authorizeCall(external, policy, end).allowed).toBe(true);
});

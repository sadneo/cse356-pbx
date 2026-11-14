import { expect, test } from "vitest";
import { authorizeExternalLeg, callerE164, dialedE164, routeOutbound } from "../src/policy.ts";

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

test("outbound calls route by the vendor rate decks and need billing and a caller ID", () => {
  const active = { status: "active" as const, pastDueAt: null, international: false };
  const callerId = "+16315550100";
  expect(routeOutbound("2125550199", active, callerId)).toEqual({
    allowed: true,
    e164: "+12125550199",
    vendor: "us",
    callerId,
  });
  // Canada is a +1 country on the international vendor's deck.
  expect(routeOutbound("12045550100", active, callerId)).toEqual({
    allowed: false,
    reason: "international_not_enabled",
    e164: "+12045550100",
  });
  expect(routeOutbound("01144201234567", { ...active, international: true }, callerId)).toEqual(
    expect.objectContaining({ allowed: true, e164: "+44201234567", vendor: "intl" }),
  );
  expect(routeOutbound("+84912345678", { ...active, international: true }, callerId)).toEqual({
    allowed: false,
    reason: "unroutable",
    e164: "+84912345678",
  });
  expect(routeOutbound("2125550199", undefined, callerId)).toMatchObject({
    reason: "billing_unavailable",
  });
  expect(routeOutbound("2125550199", active, undefined)).toMatchObject({
    reason: "no_caller_id",
  });
});

test("outbound numbers are dialed only in the accepted US and international forms", () => {
  expect(dialedE164("2125550199")).toBe("+12125550199");
  expect(dialedE164("12125550199")).toBe("+12125550199");
  expect(dialedE164("+442071234567")).toBe("+442071234567");
  expect(dialedE164("011442071234567")).toBe("+442071234567");
  // Nine digits, or eleven not starting with 1, are none of the accepted forms.
  for (const dialed of ["441234567", "44207123456", "+0123456789", "011"])
    expect(dialedE164(dialed)).toBeNull();
});

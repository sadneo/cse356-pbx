import { expect, test } from "vitest";
import { externalLeg } from "../src/external.ts";

const active = { status: "active" as const, pastDueAt: null, international: false };
const account = { policy: active, callerId: "+16315550100" };

test("US numbers dial as 10 digits, 1 + 10 digits, or E.164; others as E.164 or 011", () => {
  for (const dialed of ["2125550100", "12125550100", "+12125550100"])
    expect(externalLeg(dialed, account)).toMatchObject({ number: "+12125550100", vendor: "us" });
  const international = { ...account, policy: { ...active, international: true } };
  for (const dialed of ["+493012345678", "011493012345678"])
    expect(externalLeg(dialed, international)).toMatchObject({ number: "+493012345678" });
});

test("malformed numbers are refused without reaching a vendor", () => {
  for (const dialed of [
    "",
    "212555010",
    "0125550100",
    "112555501000",
    "+0123456",
    "011",
    "1-212-555",
  ])
    expect(externalLeg(dialed, account)).toMatchObject({
      dial: null,
      blocked: false,
      cause: "INVALID_NUMBER_FORMAT",
    });
  expect(externalLeg("+84912345678", account)).toMatchObject({
    dial: null,
    blocked: false,
    cause: "NO_ROUTE_DESTINATION",
  });
});

test("the longest rate-deck prefix picks the vendor, so other +1 countries go international", () => {
  const international = { ...account, policy: { ...active, international: true } };
  expect(externalLeg("+12045550100", international)).toMatchObject({ vendor: "intl" });
  expect(externalLeg("+442071234567", international)).toMatchObject({ vendor: "intl" });
  expect(externalLeg("+18085550100", international)).toMatchObject({ vendor: "us" });
});

test("past-due accounts and international calls without the add-on are blocked", () => {
  const barred = { dial: null, blocked: true, cause: "OUTGOING_CALL_BARRED" };
  expect(
    externalLeg("2125550100", { ...account, policy: { ...active, status: "past_due" } }),
  ).toMatchObject(barred);
  expect(externalLeg("2125550100", { ...account, policy: undefined })).toMatchObject(barred);
  expect(externalLeg("+12045550100", account)).toMatchObject({ ...barred, number: "+12045550100" });
});

test("an account without a phone number has no caller ID and is blocked", () => {
  expect(externalLeg("2125550100", { ...account, callerId: null })).toMatchObject({
    dial: null,
    blocked: true,
    cause: "OUTGOING_CALL_BARRED",
  });
});

test("the dial string reaches the vendor gateway with caller ID and accounting variables", () => {
  const leg = externalLeg("2125550100", account);
  expect(leg.dial).toBe(
    "[pbx_external=true,pbx_vendor=us,pbx_callee=+12125550100,origination_caller_id_number=+16315550100]sofia/gateway/us/+12125550100",
  );
});

import { expect, test } from "vitest";
import { externalNumber } from "./api.ts";
import { eventSchema } from "./index.ts";

test("extension snapshots published before forwarding still parse, with forwarding cleared", () => {
  const id = "11111111-1111-4111-8111-111111111111";
  const event = eventSchema.parse({
    id: "22222222-2222-4222-8222-222222222222",
    type: "extension.upserted",
    contractVersion: 1,
    aggregateId: id,
    aggregateVersion: 3,
    occurredAt: "2026-11-12T00:00:00.000Z",
    payload: {
      id,
      businessId: id,
      assignedUserId: null,
      number: "101",
      displayName: "Front desk",
      sipUsername: "e_test",
      sipHa1: "a".repeat(32),
      enabled: true,
      revision: 3,
    },
  });
  expect(event.payload).toMatchObject({
    forwardAlways: null,
    forwardBusy: null,
    forwardNoAnswer: null,
    externalNumbers: [],
  });
});

test("outside numbers accept the outbound dialing forms and store E.164", () => {
  for (const [input, stored] of [
    ["+442071838750", "+442071838750"],
    ["011442071838750", "+442071838750"],
    ["6315550100", "+16315550100"],
    ["16315550100", "+16315550100"],
  ])
    expect(externalNumber.parse(input)).toBe(stored);
  for (const input of ["1234567", "0631555010", "+0123456", "631-555-0100", ""])
    expect(externalNumber.safeParse(input).success).toBe(false);
});

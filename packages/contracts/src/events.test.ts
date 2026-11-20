import { expect, test } from "vitest";
import { eventSchema } from "./index.ts";

test("business departure events identify the business in their envelope", () => {
  const businessId = "11111111-1111-4111-8111-111111111111";
  const event = {
    id: "22222222-2222-4222-8222-222222222222",
    type: "business.departed",
    contractVersion: 1,
    aggregateId: businessId,
    aggregateVersion: 1,
    occurredAt: "2026-11-12T00:00:00.000Z",
    payload: { businessId },
  };
  expect(eventSchema.safeParse(event).success).toBe(true);
  expect(
    eventSchema.safeParse({ ...event, aggregateId: "33333333-3333-4333-8333-333333333333" })
      .success,
  ).toBe(false);
});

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
  });
});

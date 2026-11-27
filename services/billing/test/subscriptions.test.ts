import { expect, test } from "vitest";
import { cancelIfDeparted, subscriptionQuote } from "../src/subscriptions.ts";
import type { Transaction } from "../src/schema.ts";

test("subscription quotes use the account's local weekly boundary and aggregate quantity before rounding", () => {
  const args = ["2026-11-09T17:00:00Z", "America/New_York", "2026-11-12T17:00:00Z"] as const;
  const plan = subscriptionQuote("8.99", 1, ...args);
  expect(plan.amountCents).toBe("449");
  expect(plan.periodStart.toISOString()).toBe("2026-11-09T05:00:00.000Z");
  expect(plan.periodEnd.toISOString()).toBe("2026-11-16T05:00:00.000Z");
  expect(subscriptionQuote("1.99", 3, ...args).amountCents).toBe("298");
});

test("subscription proration uses elapsed time across daylight-saving changes", () => {
  const quote = subscriptionQuote(
    "8.99",
    1,
    "2026-10-26T16:00:00Z",
    "America/New_York",
    "2026-10-30T16:00:00Z",
  );
  expect(quote.periodStart.toISOString()).toBe("2026-10-26T04:00:00.000Z");
  expect(quote.periodEnd.toISOString()).toBe("2026-11-02T05:00:00.000Z");
  expect(quote.amountCents).toBe("324");
});

test("a failed departure lookup skips the event without touching the database", async () => {
  const untouched = new Proxy({} as Transaction, {
    get: () => {
      throw new Error("The transaction must not be used");
    },
  });
  const businessId = "00000000-0000-4000-8000-000000000001";
  await expect(
    cancelIfDeparted(untouched, businessId, async () => {
      throw new Error("PBX timed out");
    }),
  ).resolves.toBeUndefined();
  await expect(cancelIfDeparted(untouched, businessId, async () => false)).resolves.toBeUndefined();
});

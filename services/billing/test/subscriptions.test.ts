import { expect, test } from "vitest";
import { subscriptionQuote } from "../src/subscriptions.ts";

test("subscription quotes use the account's local weekly boundary and aggregate quantity before rounding", () => {
  const args = ["2026-11-09T17:00:00Z", "America/New_York", "2026-11-12T17:00:00Z"] as const;
  const plan = subscriptionQuote("plan", 1, ...args);
  expect(plan.amountCents).toBe("449");
  expect(plan.periodStart.toISOString()).toBe("2026-11-09T05:00:00.000Z");
  expect(plan.periodEnd.toISOString()).toBe("2026-11-16T05:00:00.000Z");
  expect(subscriptionQuote("extension", 3, ...args).amountCents).toBe("298");
});

test("subscription proration uses elapsed time across daylight-saving changes", () => {
  const quote = subscriptionQuote(
    "plan",
    1,
    "2026-10-26T16:00:00Z",
    "America/New_York",
    "2026-10-30T16:00:00Z",
  );
  expect(quote.periodStart.toISOString()).toBe("2026-10-26T04:00:00.000Z");
  expect(quote.periodEnd.toISOString()).toBe("2026-11-02T05:00:00.000Z");
  expect(quote.amountCents).toBe("324");
});

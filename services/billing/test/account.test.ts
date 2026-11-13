import { expect, test } from "vitest";
import { settledAccount } from "../src/account.ts";
import type { accounts } from "../src/schema.ts";

const account = {
  businessId: "020f13b2-9768-47dd-98e9-ab7762a0fbad",
  status: "active",
  timezone: "America/New_York",
  gatewayCustomerId: "cus_1",
  customerCreateStartedAt: null,
  setupIntentId: "seti_1",
  setupIntentAt: null,
  paymentMethodId: "pm_1",
  paidThrough: new Date("2026-11-19T05:00:00Z"),
  nextCheckAt: null,
  signedUpAt: new Date("2026-11-12T12:00:00Z"),
  nextBillingAt: new Date("2026-11-19T05:00:00Z"),
  pastDueAt: null,
  callRecordingThrough: null,
  internationalCallingThrough: null,
  policyPublished: false,
  revision: 1,
  createdAt: new Date("2026-11-12T12:00:00Z"),
} satisfies typeof accounts.$inferSelect;

test("pending accounts are rejected before purchase prerequisites are assumed", () => {
  expect(() =>
    settledAccount({ ...account, status: "pending", paymentMethodId: null, signedUpAt: null }),
  ).toThrow(expect.objectContaining({ code: "PAYMENT_REQUIRED", status: 402 }));
});

test.each(["gatewayCustomerId", "setupIntentId", "paymentMethodId", "signedUpAt"] as const)(
  "settled accounts require their %s invariant at the database boundary",
  (field) => {
    expect(() => settledAccount({ ...account, [field]: null })).toThrow(
      expect.objectContaining({ code: "INTERNAL_SERVER_ERROR" }),
    );
  },
);

test.each(["active", "past_due"] as const)(
  "settled %s accounts retain their payment references",
  (status) => {
    const result = settledAccount({ ...account, status });
    expect(result.paymentMethodId).toBe("pm_1");
    expect(result.signedUpAt.toISOString()).toBe("2026-11-12T12:00:00.000Z");
    expect(result.status).toBe(status);
  },
);

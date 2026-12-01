import { fc, test } from "@fast-check/vitest";
import { expect } from "vitest";
import { Decimal } from "../src/decimal.ts";
import {
  billableSeconds,
  costCents,
  findRoute,
  rateLeg,
  type Prices,
  type RateDecks,
  type RatingInput,
} from "../src/rating.ts";

// Rows copied from the course rate decks.
const decks: RateDecks = {
  us: [
    { prefix: "1", destination: "United States", ratePerMinute: "0.0060" },
    { prefix: "1808", destination: "United States - Hawaii", ratePerMinute: "0.0120" },
  ],
  intl: [
    { prefix: "1204", destination: "Canada", ratePerMinute: "0.0090" },
    { prefix: "1787", destination: "Puerto Rico", ratePerMinute: "0.0120" },
    { prefix: "1264", destination: "Anguilla", ratePerMinute: "0.1200" },
    { prefix: "49", destination: "Germany", ratePerMinute: "0.0110" },
    { prefix: "4915", destination: "Germany - Mobile", ratePerMinute: "0.0350" },
  ],
};

// 10 x the $0.006 base US rate is 6c/min.
const prices: Prices = {
  usMultiplier: "10",
  tollFreeInPerMinute: "0.06",
  intlMultiplier: "6",
  intlMinimumPerMinute: "0.06",
};

function outgoing(callee: string, vendor: "us" | "intl", answeredSeconds: number): RatingInput {
  return {
    leg: { direction: "outgoing", external: true, vendor, callee, answeredSeconds },
    didTollFree: false,
    includedSecondsRemaining: 0,
    decks,
    prices,
    tollFreeInCostPerMinute: "0.025",
  };
}

test.prop([fc.nat(100_000)])("answered time bills in 30/6 increments", (answered) => {
  const billed = billableSeconds(answered);
  if (answered === 0) return void expect(billed).toBe(0);
  expect(billed).toBeGreaterThanOrEqual(Math.max(30, answered));
  expect(billed % 6).toBe(0);
  expect(billed === 30 || billed - answered < 6).toBe(true);
});

// Short prefixes over a few digits, so random numbers often match several rows.
const row = fc.record({
  prefix: fc.stringMatching(/^[1-3]{1,4}$/),
  destination: fc.string(),
  ratePerMinute: fc.constant("0.01"),
});
const rows = fc.array(row, { maxLength: 8 });

test.prop([fc.record({ us: rows, intl: rows }), fc.stringMatching(/^[1-3]{0,8}$/)])(
  "the longest prefix across both decks picks the vendor, and unlisted destinations have no route",
  (decks, digits) => {
    const route = findRoute(decks, `+${digits}`);
    const longest = [...decks.us, ...decks.intl].filter((row) => digits.startsWith(row.prefix));
    expect(route?.prefix.length ?? 0).toBe(Math.max(0, ...longest.map((row) => row.prefix.length)));
    if (route) expect(decks[route.vendor].map((row) => row.prefix)).toContain(route.prefix);
  },
);

test("vendor cost is per answered second without 30/6", () => {
  // 61s at $0.006/min = 0.61 cents; 30/6 would have made it 66s.
  expect(costCents(61, "0.0060")).toBe("0.61");
  // 7s at $0.009/min is a repeating decimal, kept to millionths of a cent.
  expect(costCents(7, "0.0090")).toBe("0.105");
  expect(costCents(1, "0.0110")).toBe("0.018333");
});

test.prop([fc.nat(10_000), fc.nat(1_000).map((minutes) => minutes * 6)])(
  "US legs use shared included minutes first, then fractional cents with no per-call rounding",
  (answered, remaining) => {
    const rating = rateLeg({
      ...outgoing("+12125550100", "us", answered),
      includedSecondsRemaining: remaining,
    });
    if (rating.kind !== "us") return void expect(answered).toBe(0);
    const { includedSeconds, chargedSeconds, billableSeconds } = rating;
    expect(includedSeconds + chargedSeconds).toBe(billableSeconds);
    expect(includedSeconds).toBeLessThanOrEqual(remaining);
    // Charged time only once the included minutes are used up.
    if (chargedSeconds > 0) expect(includedSeconds).toBe(remaining);
    // 6c/min, unrounded.
    expect(rating.chargeCents).toBe(new Decimal(String(chargedSeconds)).div("10").toString());
    // Included time is free to the customer but still costs us the vendor's per-second rate.
    expect(rating.costCents).toBe(costCents(answered, "0.0060"));
  },
);

test("US legs are priced at a multiple of the destination's vendor rate", () => {
  // Hawaii: 10 x $0.012 = 12c/min.
  expect(rateLeg(outgoing("+18085550100", "us", 60))).toMatchObject({
    kind: "us",
    chargeCents: "12",
    customerRatePerMinute: "0.12",
    vendorRatePerMinute: "0.0120",
  });
});

test("rounding a rated fractional-cent charge defaults to rounding down", () => {
  const rating = rateLeg(outgoing("+12125550100", "us", 61));
  expect(rating).toMatchObject({ kind: "us", chargeCents: "6.6" });
  if (rating.kind === "unrateable") throw new Error(rating.reason);
  expect(new Decimal(rating.chargeCents).round(0).toString()).toBe("6");
});

test.each([1, 5, 7, 29, 30.5, -6, NaN, Infinity])(
  "invalid shared included-second balances are rejected: %s",
  (includedSecondsRemaining) => {
    expect(() =>
      rateLeg({ ...outgoing("+12125550100", "us", 61), includedSecondsRemaining }),
    ).toThrow(RangeError);
  },
);

test("international legs never use included minutes and are priced at 6x the vendor rate, at least 6c", () => {
  const canada = rateLeg({
    ...outgoing("+12045550100", "intl", 60),
    includedSecondsRemaining: 600,
  });
  // 6 x 0.9c = 5.4c is below the 6c minimum.
  expect(canada).toMatchObject({ kind: "intl", includedSeconds: 0, chargeCents: "6" });
  const anguilla = rateLeg(outgoing("+12645550100", "intl", 60));
  expect(anguilla).toMatchObject({ chargeCents: "72" });
});

test("answered incoming toll-free legs are charged per minute; other non-external legs are free", () => {
  const base = outgoing("+18005550100", "us", 61);
  const tollFree = rateLeg({
    ...base,
    leg: { ...base.leg, direction: "incoming", external: false, vendor: null },
    didTollFree: true,
    includedSecondsRemaining: 600,
  });
  // 66 billable seconds at 6c/min = 6.6c; DID provider cost 61s at 2.5c/min.
  expect(tollFree).toMatchObject({
    kind: "toll_free_in",
    includedSeconds: 0,
    chargeCents: "6.6",
    costCents: "2.541667",
  });
  const local = rateLeg({
    ...base,
    leg: { ...base.leg, direction: "incoming", external: false, vendor: null },
  });
  expect(local).toMatchObject({ kind: "free", chargeCents: "0" });
});

test("legs whose vendor or destination cannot be priced are flagged instead of guessed", () => {
  expect(rateLeg(outgoing("+12045550100", "us", 60))).toMatchObject({ kind: "unrateable" });
  expect(rateLeg(outgoing("+84912345678", "intl", 60))).toMatchObject({ kind: "unrateable" });
});

test("unanswered legs are free even when routing metadata is unavailable", () => {
  const input = outgoing("+84912345678", "intl", 0);
  expect(rateLeg({ ...input, leg: { ...input.leg, vendor: null } })).toMatchObject({
    kind: "free",
    billableSeconds: 0,
    costCents: "0",
    chargeCents: "0",
  });
});

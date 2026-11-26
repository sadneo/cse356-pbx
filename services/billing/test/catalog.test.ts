import { expect, test } from "vitest";
import { usdAmount, type PriceList } from "@pbx/contracts/api";
import {
  catalogView,
  initialPrices,
  ourCosts,
  priceListProblems,
  rateDecks,
} from "../src/catalog.ts";
import { Decimal } from "../src/decimal.ts";

test("the price list shows customer prices by prefix from the course rate decks", () => {
  const catalog = catalogView(initialPrices, rateDecks);
  const find = (prefix: string) => catalog.destinations.find((row) => row.prefix === prefix);
  // US: 3.3333 x the vendor rate.
  expect(find("1")).toMatchObject({ region: "us", pricePerMinute: "0.0199998" });
  expect(find("1808")).toMatchObject({
    region: "us",
    destination: "United States - Hawaii",
    pricePerMinute: "0.0399996",
  });
  // Canada: 3 x $0.009 = $0.027, raised to the $0.05 minimum.
  expect(find("1204")).toMatchObject({ region: "international", pricePerMinute: "0.05" });
  expect(find("1787")).toMatchObject({ region: "international", destination: "Puerto Rico" });
  // Anguilla: 3 x $0.12.
  expect(find("1264")).toMatchObject({ pricePerMinute: "0.36" });
  expect(JSON.stringify(catalog)).not.toContain("0.0090");
});

test("rate deck rows are well-formed", () => {
  for (const row of [...rateDecks.us, ...rateDecks.intl]) {
    expect(row.prefix, row.destination).toMatch(/^\d+$/);
    expect(row.destination).not.toBe("");
    expect(usdAmount.safeParse(row.ratePerMinute).success, row.destination).toBe(true);
  }
});

test("the initial prices pass every ceiling and sit at or above our costs", () => {
  expect(priceListProblems(initialPrices)).toEqual([]);
  const costs = ourCosts();
  for (const key of ["extension", "localNumber", "tollFreeNumber", "callRecording"] as const)
    expect(new Decimal(initialPrices[key]).gte(costs[key]), key).toBe(true);
  for (const key of ["usMultiplier", "intlMultiplier"] as const)
    expect(new Decimal(initialPrices.usage[key]).gt(costs[key]), key).toBe(true);
});

test("our costs are break-even prices after provider cost and card fees", () => {
  const highestUs = rateDecks.us
    .map((row) => new Decimal(row.ratePerMinute))
    .reduce((highest, rate) => (rate.gt(highest) ? rate : highest));
  expect(ourCosts()).toEqual({
    extension: "0",
    // (2 + 0.30) / 0.971 and (3 + 0.30) / 0.971, rounded up.
    localNumber: "2.3687",
    tollFreeNumber: "3.3986",
    internationalCalling: "0",
    callRecording: "0",
    usPerMinute: highestUs.toFixed(),
    // The UK's 0.05 provider cost / 0.971.
    tollFreeInPerMinute: "0.0515",
    usMultiplier: "1",
    intlMultiplier: "1",
  });
});

test("prices below our costs can still be saved", () => {
  const prices = structuredClone(initialPrices);
  prices.localNumber = "0.01";
  prices.usage = { ...prices.usage, usMultiplier: "0", intlMultiplier: "0.5" };
  expect(priceListProblems(prices)).toEqual([]);
});

test.each<[string, (prices: PriceList) => void, string]>([
  ["plan above 11.50 per included extension", (p) => (p.plan.price = "57.51"), "Plan price"],
  ["extension above its ceiling", (p) => (p.extension = "11.51"), "Extension 11.51"],
  ["local number above its ceiling", (p) => (p.localNumber = "3.26"), "Local number 3.26"],
  ["add-on above its ceiling", (p) => (p.callRecording = "4.61"), "Call recording"],
  ["international multiplier above 6", (p) => (p.usage.intlMultiplier = "6.1"), "multiplier"],
  // The priciest US prefix is $0.015/min, so 4x reaches the $0.06 ceiling.
  ["US multiplier above 4", (p) => (p.usage.usMultiplier = "4.01"), "US multiplier 4.01"],
  [
    "prepaid top-up above 25 per 10 extensions",
    (p) => (p.prepaid = { topUpPer10Extensions: "25.01", topUpBelow: "5" }),
    "Prepaid top-up 25.01",
  ],
  [
    "prepaid top-up below the card minimum",
    (p) => (p.prepaid = { topUpPer10Extensions: "0.49", topUpBelow: "0" }),
    "at least 0.50",
  ],
  [
    "prepaid threshold at the top-up",
    (p) => (p.prepaid = { topUpPer10Extensions: "10", topUpBelow: "10" }),
    "threshold",
  ],
])("rejects a %s", (_name, change, problem) => {
  const prices = structuredClone(initialPrices);
  change(prices);
  expect(priceListProblems(prices).join("\n")).toContain(problem);
});

test.each([
  ["Local", initialPrices.localNumber, "2"],
  ["Toll-free", initialPrices.tollFreeNumber, "3"],
])(
  "%s renewal uses the lowest cent price covering the supplier and standalone payment fee",
  (_name, price, cost) => {
    const net = (value: Decimal) => value.times("0.971").minus("0.30");
    expect(net(new Decimal(price)).gte(cost)).toBe(true);
    expect(net(new Decimal(price).minus("0.01")).lt(cost)).toBe(true);
  },
);

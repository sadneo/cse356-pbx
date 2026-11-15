import { expect, test } from "vitest";
import { usdAmount, type PriceList } from "@pbx/contracts/api";
import { catalogView, initialPrices, priceListProblems, rateDecks } from "../src/catalog.ts";
import { Decimal } from "../src/decimal.ts";

test("the price list shows customer prices by prefix from the course rate decks", () => {
  const catalog = catalogView(initialPrices, rateDecks);
  const find = (prefix: string) => catalog.destinations.find((row) => row.prefix === prefix);
  expect(find("1")).toMatchObject({ region: "us", pricePerMinute: "0.02" });
  expect(find("1808")).toMatchObject({ region: "us", destination: "United States - Hawaii" });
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

test("the initial prices pass every ceiling and cost check", () => {
  expect(priceListProblems(initialPrices)).toEqual([]);
});

test.each<[string, (prices: PriceList) => void, string]>([
  ["plan above 11.50 per included extension", (p) => (p.plan.price = "57.51"), "Plan price"],
  ["extension above its ceiling", (p) => (p.extension = "11.51"), "Extension 11.51"],
  ["local number above its ceiling", (p) => (p.localNumber = "3.26"), "Local number 3.26"],
  ["add-on above its ceiling", (p) => (p.callRecording = "4.61"), "Call recording"],
  ["international multiplier above 6", (p) => (p.usage.intlMultiplier = "6.1"), "multiplier"],
  ["US minute at vendor cost", (p) => (p.usage.usPerMinute = "0.01"), "highest US vendor"],
  [
    "plan not covering its included minutes",
    (p) => (p.plan.includedUsMinutes = 100_000),
    "included US minutes",
  ],
  [
    "toll-free minute below provider cost after fees",
    (p) => (p.usage.tollFreeInPerMinute = "0.05"),
    "0.05 provider cost",
  ],
  [
    "international below vendor rate",
    (p) => {
      p.usage.intlMultiplier = "1";
      p.usage.intlMinimumPerMinute = "0";
    },
    "above the vendor rate",
  ],
  ["local number below provider cost", (p) => (p.localNumber = "2.36"), "Local number must"],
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

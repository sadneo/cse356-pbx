import { expect, test } from "vitest";
import { usdAmount } from "@pbx/contracts/api";
import { catalogView, ceilings, pricing, rateDecks } from "../src/catalog.ts";
import { Decimal } from "../src/decimal.ts";
import { intlPricePerMinute } from "../src/rating.ts";

test("the price list shows customer prices by prefix from the course rate decks", () => {
  const catalog = catalogView(pricing, rateDecks);
  const find = (prefix: string) => catalog.destinations.find((row) => row.prefix === prefix);
  expect(find("1")).toMatchObject({ region: "us", pricePerMinute: "0.02" });
  expect(find("1808")).toMatchObject({ region: "us", destination: "United States - Hawaii" });
  // Canada: 3 x $0.009 = $0.027, raised to the $0.03 minimum.
  expect(find("1204")).toMatchObject({ region: "international", pricePerMinute: "0.03" });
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

test("every price is within its course ceiling (PROJECT.md section 2)", () => {
  const within = (name: string, price: string, ceiling: Decimal | string) =>
    expect(
      new Decimal(price).lte(ceiling),
      `${name} ${price} exceeds the course ceiling ${ceiling.toString()}`,
    ).toBe(true);
  within(
    "Plan",
    pricing.plan.price,
    new Decimal(ceilings.perIncludedExtension).times(String(pricing.plan.includedExtensions)),
  );
  within("Extension", pricing.extension, ceilings.extension);
  within("Local number", pricing.localNumber, ceilings.localNumber);
  within("Toll-free number", pricing.tollFreeNumber, ceilings.tollFreeNumber);
  within("International calling", pricing.internationalCalling, ceilings.addOn);
  within("Call recording", pricing.callRecording, ceilings.addOn);
  within("US per minute", pricing.usage.usPerMinute, ceilings.usPerMinute);
  within(
    "Incoming toll-free per minute",
    pricing.usage.tollFreeInPerMinute,
    ceilings.tollFreeInPerMinute,
  );
  for (const row of rateDecks.intl)
    within(
      `${row.destination} per minute`,
      intlPricePerMinute(row.ratePerMinute, pricing.usage),
      intlPricePerMinute(row.ratePerMinute, {
        intlMultiplier: ceilings.intlMultiplier,
        intlMinimumPerMinute: ceilings.intlMinimumPerMinute,
      }),
    );
});

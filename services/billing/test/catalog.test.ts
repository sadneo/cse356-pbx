import { expect, test } from "vitest";
import { catalogView, loadRateDecks, pricing } from "../src/catalog.ts";

const decks = await loadRateDecks(new URL("../rates/", import.meta.url));

test("the price list shows customer prices by prefix from the shipped course rate decks", () => {
  const catalog = catalogView(pricing, decks);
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

test("prices above the course ceilings stop the catalog from being served", () => {
  expect(() =>
    catalogView({ ...pricing, plan: { ...pricing.plan, price: "23.01" } }, decks),
  ).toThrow(RangeError);
  expect(() => catalogView({ ...pricing, localNumber: "3.26" }, decks)).toThrow(RangeError);
  expect(() =>
    catalogView({ ...pricing, usage: { ...pricing.usage, intlMultiplier: "7" } }, decks),
  ).toThrow(RangeError);
});

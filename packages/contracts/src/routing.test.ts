import { expect, test } from "vitest";
import { findRoute, rateDecks, type RateDecks } from "./routing.ts";

// Rows copied from the course rate decks.
const decks: RateDecks = {
  us: [
    { prefix: "1", destination: "United States", ratePerMinute: "0.0060" },
    { prefix: "1808", destination: "United States - Hawaii", ratePerMinute: "0.0120" },
  ],
  intl: [
    { prefix: "1204", destination: "Canada", ratePerMinute: "0.0090" },
    { prefix: "1787", destination: "Puerto Rico", ratePerMinute: "0.0120" },
    { prefix: "49", destination: "Germany", ratePerMinute: "0.0110" },
    { prefix: "4915", destination: "Germany - Mobile", ratePerMinute: "0.0350" },
  ],
};

test("the longest prefix across both decks picks the vendor, and unlisted destinations have no route", () => {
  expect(findRoute(decks, "+12125550100")).toMatchObject({ vendor: "us", prefix: "1" });
  expect(findRoute(decks, "+18085550100")).toMatchObject({ vendor: "us", prefix: "1808" });
  expect(findRoute(decks, "+12045550100")).toMatchObject({ vendor: "intl", prefix: "1204" });
  expect(findRoute(decks, "+17875550100")).toMatchObject({
    vendor: "intl",
    destination: "Puerto Rico",
  });
  expect(findRoute(decks, "+4915112345678")).toMatchObject({ prefix: "4915" });
  expect(findRoute(decks, "+84912345678")).toBeNull();
});

test("the course decks send non-US +1 countries and territories to the international vendor", () => {
  expect(findRoute(rateDecks, "+12125550100")?.vendor).toBe("us");
  for (const number of ["+12045550100", "+17875550100", "+18765550100"])
    expect(findRoute(rateDecks, number)?.vendor, number).toBe("intl");
});

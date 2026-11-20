import { expect, test } from "vitest";
import { flashSale, salePrices } from "../src/flash-sale.ts";
import { catalogView, initialPrices, rateDecks } from "../src/catalog.ts";
import { saleWindowsSchema } from "@pbx/contracts/api";

test.each([
  ["2026-11-16T07:59:59.999Z", false],
  ["2026-11-16T08:00:00Z", true],
  ["2026-11-16T11:59:59.999Z", true],
  ["2026-11-16T12:00:00Z", false],
  ["2026-11-16T20:29:59.999Z", false],
  ["2026-11-16T20:30:00Z", true],
  ["2026-11-16T21:49:59.999Z", true],
  ["2026-11-16T21:50:00Z", false],
  ["2026-11-17T20:30:00Z", false],
  ["2026-11-18T20:30:00Z", true],
  ["2026-03-08T06:59:59.999Z", false],
  ["2026-03-08T07:00:00Z", true],
  ["2026-03-08T11:00:00Z", false],
  ["2026-11-01T07:59:59.999Z", false],
  ["2026-11-01T08:00:00Z", true],
] as const)("New York flash sale at %s is %s", (instant, active) => {
  const at = new Date(instant);
  const sale = flashSale(true, at);
  expect(sale.active).toBe(active);
  expect(Date.parse(sale.nextChangeAt!)).toBeGreaterThan(at.getTime());
  expect(flashSale(true, new Date(sale.nextChangeAt!)).active).toBe(!active);
});

test("disabled schedules never discount purchases and free catalogs retain allowances", () => {
  expect(flashSale(false, new Date("2026-11-16T08:00:00Z"))).toMatchObject({
    active: false,
    nextChangeAt: null,
  });
  const free = salePrices(initialPrices);
  expect(free.plan).toEqual({ ...initialPrices.plan, price: "0" });
  const catalog = catalogView(free, rateDecks);
  expect(catalog.phoneNumbers).toEqual({ local: "0", tollFree: "0" });
  expect(catalog.addOns).toEqual({ internationalCalling: "0", callRecording: "0" });
  expect(catalog.extension).toBe("0");
  expect(catalog.destinations.every((destination) => destination.pricePerMinute === "0")).toBe(
    true,
  );
});

test("custom weekdays replace daytime sales and overlapping windows have one end", () => {
  const windows = [
    { days: [1], start: "10:00", end: "11:00" },
    { days: [1], start: "10:30", end: "12:00" },
  ];
  expect(flashSale(true, new Date("2026-11-16T15:45:00Z"), windows)).toMatchObject({
    active: true,
    nextChangeAt: "2026-11-16T17:00:00.000Z",
  });
  expect(flashSale(true, new Date("2026-11-16T20:30:00Z"), windows).active).toBe(false);
  expect(flashSale(true, new Date("2026-11-17T15:45:00Z"), windows)).toMatchObject({
    active: false,
    nextChangeAt: "2026-11-23T15:00:00.000Z",
  });
});

test("adjacent overnight windows stay active through midnight", () => {
  const windows = [
    { days: [1], start: "22:00", end: "24:00" },
    { days: [2], start: "00:00", end: "02:00" },
  ];
  expect(flashSale(true, new Date("2026-11-17T04:00:00Z"), windows)).toMatchObject({
    active: true,
    nextChangeAt: "2026-11-17T07:00:00.000Z",
  });
});

test("empty and continuously active schedules have no false next transition", () => {
  const at = new Date("2026-11-16T12:00:00Z");
  expect(flashSale(true, at, [])).toMatchObject({ active: false, nextChangeAt: null });
  expect(
    flashSale(true, at, [{ days: [1, 2, 3, 4, 5, 6, 7], start: "00:00", end: "24:00" }]),
  ).toMatchObject({ active: true, nextChangeAt: null });
});

test.each([
  { days: [1], start: "23:00", end: "02:00" },
  { days: [0], start: "03:00", end: "07:00" },
  { days: [], start: "03:00", end: "07:00" },
  { days: [1], start: "25:00", end: "27:00" },
])("invalid weekly windows are rejected: %j", (window) => {
  expect(saleWindowsSchema.safeParse([window]).success).toBe(false);
});

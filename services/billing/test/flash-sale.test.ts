import { expect, test } from "vitest";
import { flashSale, salePrices } from "../src/flash-sale.ts";
import { catalogView, initialPrices, rateDecks } from "../src/catalog.ts";
import { saleWindowsSchema, type SaleWindows } from "@pbx/contracts/api";

const nightly: SaleWindows = [{ days: [1, 2, 3, 4, 5, 6, 7], start: "02:30", end: "08:00" }];
const on = (windows = nightly, multiplier = "0") => ({ enabled: true, multiplier, windows });

test.each([
  ["2026-11-16T07:29:59.999Z", false],
  ["2026-11-16T07:30:00Z", true],
  ["2026-11-16T12:59:59.999Z", true],
  ["2026-11-16T13:00:00Z", false],
  ["2026-11-16T20:30:00Z", false],
  // 02:30 does not exist when clocks spring forward, so the sale starts at 03:30 EDT.
  ["2026-03-08T07:29:59.999Z", false],
  ["2026-03-08T07:30:00Z", true],
  ["2026-03-08T11:59:59.999Z", true],
  ["2026-03-08T12:00:00Z", false],
  ["2026-11-01T07:29:59.999Z", false],
  ["2026-11-01T07:30:00Z", true],
] as const)("New York flash sale at %s is %s", (instant, active) => {
  const at = new Date(instant);
  const sale = flashSale(on(), at);
  expect(sale.active).toBe(active);
  expect(Date.parse(sale.nextChangeAt!)).toBeGreaterThan(at.getTime());
  expect(flashSale(on(), new Date(sale.nextChangeAt!)).active).toBe(!active);
});

test("disabled schedules never discount purchases and free catalogs retain allowances", () => {
  expect(flashSale({ ...on(), enabled: false }, new Date("2026-11-16T08:00:00Z"))).toMatchObject({
    active: false,
    nextChangeAt: null,
  });
  const free = salePrices(initialPrices, "0");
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
  expect(flashSale(on(windows), new Date("2026-11-16T15:45:00Z"))).toMatchObject({
    active: true,
    nextChangeAt: "2026-11-16T17:00:00.000Z",
  });
  expect(flashSale(on(windows), new Date("2026-11-16T20:30:00Z")).active).toBe(false);
  expect(flashSale(on(windows), new Date("2026-11-17T15:45:00Z"))).toMatchObject({
    active: false,
    nextChangeAt: "2026-11-23T15:00:00.000Z",
  });
});

test("adjacent overnight windows stay active through midnight", () => {
  const windows = [
    { days: [1], start: "22:00", end: "24:00" },
    { days: [2], start: "00:00", end: "02:00" },
  ];
  expect(flashSale(on(windows), new Date("2026-11-17T04:00:00Z"))).toMatchObject({
    active: true,
    nextChangeAt: "2026-11-17T07:00:00.000Z",
  });
});

test("empty and continuously active schedules have no false next transition", () => {
  const at = new Date("2026-11-16T12:00:00Z");
  expect(flashSale(on([]), at)).toMatchObject({ active: false, nextChangeAt: null });
  expect(
    flashSale(on([{ days: [1, 2, 3, 4, 5, 6, 7], start: "00:00", end: "24:00" }]), at),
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

test("a partial sale multiplies every price but the prepaid top-up", () => {
  const prepaid = { topUpPer10Extensions: "5.00", topUpBelow: "1.00" };
  const half = salePrices({ ...initialPrices, prepaid }, "0.5");
  expect(half).toMatchObject({
    plan: { price: "4.495", includedExtensions: 5 },
    extension: "0.995",
    usage: { usMultiplier: "1.6667", intlMinimumPerMinute: "0.025" },
    prepaid,
  });
});

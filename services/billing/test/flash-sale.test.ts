import { expect, test } from "vitest";
import { flashSale, salePrices } from "../src/flash-sale.ts";
import { initialPrices } from "../src/catalog.ts";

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

test("disabled schedules never change prices and sales preserve plan allowances", () => {
  expect(flashSale(false, new Date("2026-11-16T08:00:00Z"))).toMatchObject({
    active: false,
    nextChangeAt: null,
  });
  const free = salePrices(initialPrices);
  expect(free.plan).toEqual({ ...initialPrices.plan, price: "0" });
  expect([
    free.extension,
    free.localNumber,
    free.tollFreeNumber,
    free.internationalCalling,
    free.callRecording,
    ...Object.values(free.usage),
  ]).toEqual(Array(9).fill("0"));
  expect(initialPrices.plan.price).toBe("8.99");
});

import { Temporal } from "temporal-polyfill";
import { fc, test } from "@fast-check/vitest";
import { expect } from "vitest";
import { chargeableNow, periodContaining, proratedCents } from "../src/period.ts";

const at = (iso: string) => Temporal.Instant.from(iso);

// Zones with half-hour DST, DST at midnight (no 00:00 on the change day), and the date line.
const zone = fc.constantFrom(
  "America/New_York",
  "Asia/Seoul",
  "UTC",
  "Australia/Lord_Howe",
  "America/Santiago",
  "Pacific/Chatham",
  "Asia/Kolkata",
);
const instant = (min: string, max: string) =>
  fc
    .bigInt({ min: at(min).epochNanoseconds, max: at(max).epochNanoseconds })
    .map((ns) => Temporal.Instant.fromEpochNanoseconds(ns));
const signup = instant("2020-01-01T00:00:00Z", "2030-01-01T00:00:00Z");
const week = 7n * 24n * 3_600_000_000_000n;
const later = fc.bigInt({ min: 0n, max: 104n * week });

test.prop([signup, zone, later])(
  "periods start at local midnight on the signup weekday, contain the instant, and follow one another",
  (signedUpAt, timeZone, elapsed) => {
    const now = Temporal.Instant.fromEpochNanoseconds(signedUpAt.epochNanoseconds + elapsed);
    const period = periodContaining(signedUpAt, timeZone, now);
    expect(Temporal.Instant.compare(period.start, now)).toBeLessThanOrEqual(0);
    expect(Temporal.Instant.compare(now, period.end)).toBeLessThan(0);
    const start = period.start.toZonedDateTimeISO(timeZone);
    expect(start.startOfDay().equals(start)).toBe(true);
    expect(start.dayOfWeek).toBe(signedUpAt.toZonedDateTimeISO(timeZone).dayOfWeek);
    expect(periodContaining(signedUpAt, timeZone, period.end).start).toEqual(period.end);
  },
);

test.prop([signup, zone, fc.bigInt({ min: 1n, max: 104n * week })])(
  "instants before the signup anchor are rejected",
  (signedUpAt, timeZone, before) => {
    const now = Temporal.Instant.fromEpochNanoseconds(signedUpAt.epochNanoseconds - before);
    expect(() => periodContaining(signedUpAt, timeZone, now)).toThrow(RangeError);
  },
);

test("mid-period purchases are prorated over real elapsed time and rounded down to whole cents", () => {
  const week = { start: at("2026-11-11T05:00:00Z"), end: at("2026-11-18T05:00:00Z") };
  expect(proratedCents("9.99", week.start, week)).toBe("999");
  // One day of 168 hours left: 999 x 24/168 = 142.71.
  expect(proratedCents("9.99", at("2026-11-17T05:00:00Z"), week)).toBe("142");
  expect(proratedCents("9.99", week.end, week)).toBe("0");
  // One day of a 169-hour DST week: 999 x 24/169 = 141.86.
  const dstWeek = { start: at("2026-10-29T04:00:00Z"), end: at("2026-11-05T05:00:00Z") };
  expect(proratedCents("9.99", at("2026-11-04T05:00:00Z"), dstWeek)).toBe("141");
  const springWeek = { start: at("2026-03-05T05:00:00Z"), end: at("2026-03-12T04:00:00Z") };
  expect(proratedCents("9.99", at("2026-03-11T04:00:00Z"), springWeek)).toBe("143");
});

test("signup pricing freezes at 23:59 local time rather than charging the full plan", () => {
  const signup = at("2026-11-12T04:59:00Z");
  const period = periodContaining(signup, "America/New_York", signup);
  expect(proratedCents("9.99", signup, period)).toBe("856");
});

test("proration preserves nanoseconds immediately around a whole-cent boundary", () => {
  const week = { start: at("2026-11-11T00:00:00Z"), end: at("2026-11-18T00:00:00Z") };
  expect(proratedCents("0.02", at("2026-11-14T12:00:00.000000001Z"), week)).toBe("0");
  expect(proratedCents("0.02", at("2026-11-14T12:00:00Z"), week)).toBe("1");
  expect(proratedCents("0.02", at("2026-11-14T11:59:59.999999999Z"), week)).toBe("1");
  const shifted = { start: week.start, end: at("2026-11-18T00:00:00.000000022Z") };
  expect(proratedCents("0.02", at("2026-11-14T12:00:00.000000011Z"), shifted)).toBe("1");
});

test("proration multiplies cents before dividing so an exact cent is not rounded away", () => {
  const period = { start: at("2026-11-11T00:00:00Z"), end: at("2026-11-11T00:00:03Z") };
  expect(proratedCents("0.03", at("2026-11-11T00:00:02Z"), period)).toBe("1");
});

test("charges below the gateway's 50 cent minimum wait for the next invoice", () => {
  const week = { start: at("2026-11-11T05:00:00Z"), end: at("2026-11-18T05:00:00Z") };
  // A $2.29 local number with one day left is 32 cents.
  const cents = proratedCents("2.29", at("2026-11-17T05:00:00Z"), week);
  expect(cents).toBe("32");
  expect(chargeableNow(cents)).toBe(false);
  expect(chargeableNow("50")).toBe(true);
});

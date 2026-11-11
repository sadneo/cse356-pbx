import { Temporal } from "temporal-polyfill";
import { expect, test } from "vitest";
import { chargeableNow, periodContaining, proratedCents } from "../src/period.ts";

const at = (iso: string) => Temporal.Instant.from(iso);
const hours = (period: { start: Temporal.Instant; end: Temporal.Instant }) =>
  period.start.until(period.end).total("hours");

test("periods start at local midnight on the signup weekday and repeat every seven days", () => {
  // Wednesday 2026-11-11 15:00 in New York (EST, UTC-5).
  const signup = at("2026-11-11T20:00:00Z");
  expect(periodContaining(signup, "America/New_York", signup)).toEqual({
    start: at("2026-11-11T05:00:00Z"),
    end: at("2026-11-18T05:00:00Z"),
  });
  expect(periodContaining(signup, "America/New_York", at("2026-11-20T12:00:00Z"))).toEqual({
    start: at("2026-11-18T05:00:00Z"),
    end: at("2026-11-25T05:00:00Z"),
  });
});

test("the signup weekday is taken in the account's time zone", () => {
  // Tuesday evening in New York is already Wednesday in Seoul.
  const signup = at("2026-11-11T02:00:00Z");
  expect(periodContaining(signup, "America/New_York", signup).start).toEqual(
    at("2026-11-10T05:00:00Z"),
  );
  expect(periodContaining(signup, "Asia/Seoul", signup).start).toEqual(at("2026-11-10T15:00:00Z"));
});

test("weeks crossing a DST change keep local midnights and are 169 or 167 hours long", () => {
  // DST ends Sunday 2026-11-01 and starts Sunday 2026-03-08 in New York.
  const fall = periodContaining(
    at("2026-10-29T16:00:00Z"),
    "America/New_York",
    at("2026-10-30T00:00:00Z"),
  );
  expect(fall).toEqual({ start: at("2026-10-29T04:00:00Z"), end: at("2026-11-05T05:00:00Z") });
  expect(hours(fall)).toBe(169);
  const spring = periodContaining(
    at("2026-03-05T16:00:00Z"),
    "America/New_York",
    at("2026-03-06T00:00:00Z"),
  );
  expect(spring).toEqual({ start: at("2026-03-05T05:00:00Z"), end: at("2026-03-12T04:00:00Z") });
  expect(hours(spring)).toBe(167);
});

test("mid-period purchases are prorated over real elapsed time and rounded down to whole cents", () => {
  const week = { start: at("2026-11-11T05:00:00Z"), end: at("2026-11-18T05:00:00Z") };
  expect(proratedCents("9.99", week.start, week)).toBe("999");
  // One day of 168 hours left: 999 x 24/168 = 142.71.
  expect(proratedCents("9.99", at("2026-11-17T05:00:00Z"), week)).toBe("142");
  expect(proratedCents("9.99", week.end, week)).toBe("0");
  // One day of a 169-hour DST week: 999 x 24/169 = 141.86.
  const dstWeek = { start: at("2026-10-29T04:00:00Z"), end: at("2026-11-05T05:00:00Z") };
  expect(proratedCents("9.99", at("2026-11-04T05:00:00Z"), dstWeek)).toBe("141");
});

test("charges below the gateway's 50 cent minimum wait for the next invoice", () => {
  const week = { start: at("2026-11-11T05:00:00Z"), end: at("2026-11-18T05:00:00Z") };
  // A $2.29 local number with one day left is 32 cents.
  const cents = proratedCents("2.29", at("2026-11-17T05:00:00Z"), week);
  expect(cents).toBe("32");
  expect(chargeableNow(cents)).toBe(false);
  expect(chargeableNow("50")).toBe(true);
});

import { Temporal } from "temporal-polyfill";
import type { PriceList, SaleWindows } from "@pbx/contracts/api";

export const saleTimezone = "America/New_York" as const;

export const defaultSaleWindows: SaleWindows = [
  { days: [1, 2, 3, 4, 5, 6, 7], start: "03:00", end: "07:00" },
  { days: [1, 3], start: "15:30", end: "16:50" },
];

export function flashSale(enabled: boolean, at = new Date(), windows = defaultSaleWindows) {
  const state = {
    enabled,
    active: false,
    timezone: saleTimezone,
    nextChangeAt: null as string | null,
    windows,
  };
  if (!enabled || windows.length === 0) return state;
  const now = Temporal.Instant.fromEpochMilliseconds(at.getTime()).toZonedDateTimeISO(saleTimezone);
  const intervals: { start: number; end: number }[] = [];
  for (let offset = 0; offset <= 7; offset++) {
    const day = now.toPlainDate().add({ days: offset });
    for (const window of windows) {
      if (!window.days.includes(day.dayOfWeek)) continue;
      intervals.push({
        start: day.toZonedDateTime({ timeZone: saleTimezone, plainTime: window.start })
          .epochMilliseconds,
        end: (window.end === "24:00" ? day.add({ days: 1 }) : day).toZonedDateTime({
          timeZone: saleTimezone,
          plainTime: window.end === "24:00" ? "00:00" : window.end,
        }).epochMilliseconds,
      });
    }
  }
  const activeAt = (instant: number) =>
    intervals.some((window) => instant >= window.start && instant < window.end);
  state.active = activeAt(at.getTime());
  const boundaries = [...new Set(intervals.flatMap((window) => [window.start, window.end]))].sort(
    (a, b) => a - b,
  );
  const horizon = now.add({ days: 7 }).epochMilliseconds;
  const next = boundaries.find(
    (instant) => instant > at.getTime() && instant <= horizon && activeAt(instant) !== state.active,
  );
  state.nextChangeAt = next === undefined ? null : new Date(next).toISOString();
  return state;
}

export function salePrices(prices: PriceList): PriceList {
  return {
    plan: { ...prices.plan, price: "0" },
    extension: "0",
    localNumber: "0",
    tollFreeNumber: "0",
    internationalCalling: "0",
    callRecording: "0",
    usage: {
      usPerMinute: "0",
      tollFreeInPerMinute: "0",
      intlMultiplier: "0",
      intlMinimumPerMinute: "0",
    },
  };
}

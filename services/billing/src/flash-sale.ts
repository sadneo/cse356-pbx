import { Temporal } from "temporal-polyfill";
import type { FlashSaleConfig, PriceList } from "@pbx/contracts/api";
import { Decimal } from "./decimal.ts";

export const saleTimezone = "America/New_York" as const;

const noSale: FlashSaleConfig = { enabled: false, multiplier: "1", windows: [] };

/** Whether a price list's sale is active at `at`, and when that next changes. */
export function flashSale(config: FlashSaleConfig = noSale, at = new Date()) {
  const { enabled, windows } = config;
  const state = {
    ...config,
    active: false,
    timezone: saleTimezone,
    nextChangeAt: null as string | null,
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

/** Every price multiplied by `multiplier`, except the prepaid top-up and the plan's allowances. */
export function salePrices(prices: PriceList, multiplier: string): PriceList {
  const sale = (price: string) =>
    new Decimal(price).times(multiplier).round(4, Decimal.roundHalfUp).toString();
  return {
    ...prices,
    plan: { ...prices.plan, price: sale(prices.plan.price) },
    extension: sale(prices.extension),
    localNumber: sale(prices.localNumber),
    tollFreeNumber: sale(prices.tollFreeNumber),
    internationalCalling: sale(prices.internationalCalling),
    callRecording: sale(prices.callRecording),
    usage: {
      usMultiplier: sale(prices.usage.usMultiplier),
      tollFreeInPerMinute: sale(prices.usage.tollFreeInPerMinute),
      intlMultiplier: sale(prices.usage.intlMultiplier),
      intlMinimumPerMinute: sale(prices.usage.intlMinimumPerMinute),
    },
  };
}

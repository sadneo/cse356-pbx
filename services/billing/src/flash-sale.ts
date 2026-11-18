import { Temporal } from "temporal-polyfill";
import type { PriceList } from "@pbx/contracts/api";

export const saleTimezone = "America/New_York" as const;

export function flashSale(enabled: boolean, at = new Date()) {
  if (!enabled) return { enabled, active: false, timezone: saleTimezone, nextChangeAt: null };
  const now = Temporal.Instant.fromEpochMilliseconds(at.getTime()).toZonedDateTimeISO(saleTimezone);
  const minute = now.hour * 60 + now.minute;
  const classDay = now.dayOfWeek === 1 || now.dayOfWeek === 3;
  const active = (minute >= 180 && minute < 420) || (classDay && minute >= 930 && minute < 1010);
  for (const offset of [0, 1]) {
    const day = now.toPlainDate().add({ days: offset });
    const boundaries =
      day.dayOfWeek === 1 || day.dayOfWeek === 3
        ? ["03:00", "07:00", "15:30", "16:50"]
        : ["03:00", "07:00"];
    for (const time of boundaries) {
      const next = day.toZonedDateTime({ timeZone: saleTimezone, plainTime: time }).toInstant();
      if (next.epochMilliseconds > at.getTime())
        return { enabled, active, timezone: saleTimezone, nextChangeAt: next.toString() };
    }
  }
  throw new Error("No flash sale boundary found");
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

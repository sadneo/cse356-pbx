import type { Temporal } from "temporal-polyfill";
import { Decimal } from "./decimal.ts";

// Temporal (via temporal-polyfill until Node ships it) rather than hand-written Intl math:
// periods start at local midnight in the account's time zone, and a week that crosses a DST
// change is 167 or 169 hours long, which ZonedDateTime handles and fixed 7 x 24h arithmetic gets
// wrong.

export interface Period {
  start: Temporal.Instant;
  end: Temporal.Instant;
}

/**
 * The seven-day billing period containing `at`: periods start at midnight, in the account time
 * zone, on the weekday the account signed up, and the first one contains the signup itself.
 */
export function periodContaining(
  signedUpAt: Temporal.Instant,
  timeZone: string,
  at: Temporal.Instant,
): Period {
  const signupDay = signedUpAt.toZonedDateTimeISO(timeZone).toPlainDate();
  const day = at.toZonedDateTimeISO(timeZone).toPlainDate();
  const days = signupDay.until(day, { largestUnit: "days" }).days;
  const startDay = signupDay.add({ days: Math.floor(days / 7) * 7 });
  return {
    start: startDay.toZonedDateTime(timeZone).toInstant(),
    end: startDay.add({ days: 7 }).toZonedDateTime(timeZone).toInstant(),
  };
}

/**
 * Linear share of a per-period price for an item bought at `from`, in whole cents, rounded down.
 * The share uses real elapsed time, so DST weeks prorate over their true length. Rounding down
 * means the customer is never charged more than the exact share: overcharges are disputed.
 */
export function proratedCents(
  pricePerPeriod: string,
  from: Temporal.Instant,
  period: Period,
): string {
  const total = period.start.until(period.end).total("milliseconds");
  const remaining = from.until(period.end).total("milliseconds");
  if (remaining <= 0) return "0";
  const share = remaining >= total ? "1" : new Decimal(String(remaining)).div(String(total));
  return new Decimal(pricePerPeriod)
    .times("100")
    .times(share)
    .round(0, Decimal.roundDown)
    .toString();
}

// The course payment gateway rejects PaymentIntents below $0.50 with amount_too_small (verified
// against the gateway on 2026-11-10), so smaller prorated charges are carried to the next invoice
// instead of being charged immediately, and the customer is told so.
export const minimumChargeCents = "50";

/** Whether an amount can be charged on its own now, or must be added to the next invoice. */
export function chargeableNow(cents: string): boolean {
  return new Decimal(cents).gte(minimumChargeCents);
}

import { Temporal } from "temporal-polyfill";
import { Decimal } from "./decimal.ts";

/** How long after paid coverage ends an account stays active before it is past due. */
export const pastDueGrace = 24 * 60 * 60 * 1000;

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
  if (at.epochNanoseconds < signedUpAt.epochNanoseconds)
    throw new RangeError("Billing instant precedes the signup anchor");
  const signupDay = signedUpAt.toZonedDateTimeISO(timeZone).toPlainDate();
  const day = at.toZonedDateTimeISO(timeZone).toPlainDate();
  const days = signupDay.until(day, { largestUnit: "days" }).days;
  const startDay = signupDay.add({ days: Math.floor(days / 7) * 7 });
  return {
    start: startDay.toZonedDateTime(timeZone).toInstant(),
    end: startDay.add({ days: 7 }).toZonedDateTime(timeZone).toInstant(),
  };
}

/** `periodContaining` for database timestamps. */
export function periodDates(signedUpAt: Date, timeZone: string, at: Date) {
  const period = periodContaining(
    Temporal.Instant.fromEpochMilliseconds(signedUpAt.getTime()),
    timeZone,
    Temporal.Instant.fromEpochMilliseconds(at.getTime()),
  );
  return {
    periodStart: new Date(period.start.epochMilliseconds),
    periodEnd: new Date(period.end.epochMilliseconds),
  };
}

/** Linear share of a per-period price for an item bought at `from`, in whole cents, rounded down. */
export function proratedCents(
  pricePerPeriod: string,
  from: Temporal.Instant,
  period: Period,
): string {
  const total = period.end.epochNanoseconds - period.start.epochNanoseconds;
  const remaining = period.end.epochNanoseconds - from.epochNanoseconds;
  if (remaining <= 0n) return "0";
  return new Decimal(pricePerPeriod)
    .times("100")
    .times((remaining >= total ? total : remaining).toString())
    .div(total.toString())
    .round(0, Decimal.roundDown)
    .toString();
}

/** The smallest charge the payment gateway accepts. */
export const minimumChargeCents = "50";

/** Whether an amount can be charged on its own now, or must be added to the next invoice. */
export function chargeableNow(cents: string): boolean {
  return new Decimal(cents).gte(minimumChargeCents);
}

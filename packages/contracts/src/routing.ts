import type { z } from "zod";
import type { callVendor } from "./api.ts";
import intl from "./rates/intl.json" with { type: "json" };
import us from "./rates/us.json" with { type: "json" };

export type Vendor = z.infer<typeof callVendor>;

/** One row of a PSTN vendor rate deck; the rate is USD per minute as a decimal string. */
export interface RateRow {
  prefix: string;
  destination: string;
  ratePerMinute: string;
}

export type RateDecks = Record<Vendor, readonly RateRow[]>;

export interface Route extends RateRow {
  vendor: Vendor;
}

/** Course PSTN vendor rate decks, in USD per minute. */
export const rateDecks: RateDecks = { us, intl };

/**
 * Longest matching prefix across both vendor decks; null when no deck routes the number.
 * Telephony picks the outbound vendor with this and Billing rates the leg with it, so the two
 * agree: a leg sent to a different vendor is unrateable. An "intl" route needs the international
 * calling add-on.
 */
export function findRoute(decks: RateDecks, e164: string): Route | null {
  const digits = e164.startsWith("+") ? e164.slice(1) : e164;
  if (!/^\d+$/.test(digits)) return null;
  let best: Route | null = null;
  for (const vendor of ["us", "intl"] as const) {
    for (const row of decks[vendor]) {
      if (digits.startsWith(row.prefix) && (!best || row.prefix.length > best.prefix.length))
        best = { ...row, vendor };
    }
  }
  return best;
}

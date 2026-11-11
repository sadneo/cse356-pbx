import Big from "big.js";
import type { CallLegEnded } from "@pbx/contracts";
import { callLegSchema } from "@pbx/contracts/api";

// big.js rather than decimal.js (same author) because:
// - Strict mode makes big.js throw on JavaScript number inputs, so a float can never slip into
//   money arithmetic: rates and amounts enter as decimal strings, durations as integer strings.
//   decimal.js has no equivalent and silently accepts numbers such as 0.1.
// - Division precision is set in decimal places (DP), which matches how money is rounded;
//   decimal.js uses significant digits.
// - Rating only needs arithmetic, comparison and rounding, not decimal.js's extra math.
// Overcharging a course customer is disputed and costs the excess plus a $15 fee.
const Decimal = Big();
Decimal.strict = true;
Decimal.DP = 20;
Decimal.RM = Decimal.roundHalfUp;

export type Vendor = NonNullable<CallLegEnded["vendor"]>;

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

/** Customer prices in USD per minute, as decimal strings. */
export interface Prices {
  /** US minutes beyond the plan's shared included minutes. */
  usPerMinute: string;
  /** Answered incoming calls to a toll-free DID. */
  tollFreeInPerMinute: string;
  /** International price is this multiple of the vendor's rate ... */
  intlMultiplier: string;
  /** ... but never less than this. */
  intlMinimumPerMinute: string;
}

// Course price ceilings (PROJECT.md section 2). Customers' cards decline charges above them.
const usCeiling = "0.06";
const tollFreeCeiling = "0.06";
const intlCeilingMultiplier = "6";
const intlCeilingMinimum = "0.06";

/**
 * 30/6 increments on answered time: anything up to 30 seconds bills as 30, then every further
 * started 6 seconds. Unanswered legs bill nothing.
 */
export function billableSeconds(answeredSeconds: number): number {
  // Same rule as the accounting contract: a nonnegative integer, so integer math here is exact.
  callLegSchema.shape.answeredSeconds.parse(answeredSeconds);
  if (answeredSeconds === 0) return 0;
  if (answeredSeconds <= 30) return 30;
  return Math.ceil(answeredSeconds / 6) * 6;
}

/**
 * Longest matching prefix across both vendor decks picks the vendor and its rate. The US deck has
 * a catch-all "1", while non-US NANP codes (Canada, the Caribbean, and also Puerto Rico, USVI and
 * Guam) are listed in the international deck, so a longer international prefix must win. Per the
 * instructor on Piazza, the US vendor serves only the 50 states and DC, and the international
 * vendor rejects any destination missing from its deck, so no match means there is no route.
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

/** USD per minute times seconds, as exact cents. */
function centsFor(seconds: number, ratePerMinute: string): Big.Big {
  return new Decimal(String(seconds)).times(ratePerMinute).times("100").div("60");
}

/**
 * What a vendor charges us: per answered second with no 30/6 rounding. Seconds times a rate per
 * minute can be a repeating decimal, so cost is rounded to millionths of a cent. Cost is internal
 * and never billed, so this rounding cannot overcharge anyone.
 */
export function costCents(answeredSeconds: number, ratePerMinute: string): string {
  return centsFor(answeredSeconds, ratePerMinute).round(6).toString();
}

/** Customer international price for a vendor rate, refusing prices above the course ceiling. */
export function intlPricePerMinute(vendorRatePerMinute: string, prices: Prices): string {
  const vendorRate = new Decimal(vendorRatePerMinute);
  const price = vendorRate.times(prices.intlMultiplier);
  const minimum = new Decimal(prices.intlMinimumPerMinute);
  const result = price.gt(minimum) ? price : minimum;
  const scaled = vendorRate.times(intlCeilingMultiplier);
  const ceiling = scaled.gt(intlCeilingMinimum) ? scaled : new Decimal(intlCeilingMinimum);
  if (result.gt(ceiling)) throw new RangeError("International price exceeds the course ceiling");
  return result.toString();
}

function checkedPrice(price: string, ceiling: string, name: string): string {
  if (new Decimal(price).gt(ceiling)) throw new RangeError(`${name} exceeds the course ceiling`);
  return price;
}

export type Rating =
  | {
      kind: "free";
      billableSeconds: number;
      costCents: string;
      chargeCents: string;
    }
  | {
      kind: "us" | "intl" | "toll_free_in";
      billableSeconds: number;
      /** Seconds taken from the plan's shared included US minutes. */
      includedSeconds: number;
      /** Seconds charged at the per-minute price. */
      chargedSeconds: number;
      costCents: string;
      chargeCents: string;
    }
  | { kind: "unrateable"; reason: string };

export interface RatingInput {
  leg: Pick<CallLegEnded, "direction" | "external" | "vendor" | "callee" | "answeredSeconds">;
  /** Whether the leg's DID is toll-free; only matters for incoming legs. */
  didTollFree: boolean;
  /** Unused shared included US seconds before this leg, read under a lock by the caller. */
  includedSecondsRemaining: number;
  decks: RateDecks;
  prices: Prices;
  /** What the DID provider charges us per minute for answered incoming toll-free time. */
  tollFreeInCostPerMinute: string;
}

/**
 * Rate one call leg. Every placed external leg is billable (dialed, forwarded, simultaneous ring,
 * transferred); answered incoming toll-free legs are charged per minute; everything else is free.
 * The caller owns the included-minute balance and must consume includedSeconds atomically.
 */
export function rateLeg(input: RatingInput): Rating {
  const { leg, prices } = input;
  const billable = billableSeconds(leg.answeredSeconds);

  if (!leg.external) {
    if (leg.direction === "incoming" && input.didTollFree) {
      const price = checkedPrice(prices.tollFreeInPerMinute, tollFreeCeiling, "Toll-free price");
      return {
        kind: "toll_free_in",
        billableSeconds: billable,
        includedSeconds: 0,
        chargedSeconds: billable,
        costCents: costCents(leg.answeredSeconds, input.tollFreeInCostPerMinute),
        chargeCents: centsFor(billable, price).toString(),
      };
    }
    return { kind: "free", billableSeconds: billable, costCents: "0", chargeCents: "0" };
  }

  if (!leg.vendor) return { kind: "unrateable", reason: "External leg without a vendor" };
  const route = findRoute(input.decks, leg.callee);
  if (!route) return { kind: "unrateable", reason: "No route for the destination" };
  // Telephony picks the vendor at call time from the same decks; disagreement means a routing bug,
  // and charging either way could bill the wrong price, so it is surfaced instead of guessed.
  if (route.vendor !== leg.vendor)
    return { kind: "unrateable", reason: "Vendor does not match the destination's route" };
  const cost = costCents(leg.answeredSeconds, route.ratePerMinute);

  if (route.vendor === "intl") {
    const price = intlPricePerMinute(route.ratePerMinute, prices);
    return {
      kind: "intl",
      billableSeconds: billable,
      includedSeconds: 0,
      chargedSeconds: billable,
      costCents: cost,
      chargeCents: centsFor(billable, price).toString(),
    };
  }

  // 30/6 is applied to the whole leg before splitting it between included and charged time.
  // Included minutes are whole minutes and billable time is a multiple of 6 seconds, so the
  // charged part is too: a multiple of 0.1 minute times the rate is exact, with no rounding.
  const price = checkedPrice(prices.usPerMinute, usCeiling, "US price");
  const included = Math.min(billable, Math.max(0, input.includedSecondsRemaining));
  const charged = billable - included;
  return {
    kind: "us",
    billableSeconds: billable,
    includedSeconds: included,
    chargedSeconds: charged,
    costCents: cost,
    chargeCents: centsFor(charged, price).toString(),
  };
}

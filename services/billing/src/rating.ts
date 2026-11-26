import { billableSeconds, type CallLegEnded } from "@pbx/contracts";
import { Decimal } from "./decimal.ts";
import {
  findRoute,
  type RateDecks,
  type RateRow,
  type Route,
  type Vendor,
} from "@pbx/contracts/rates";

export { billableSeconds, findRoute, type RateDecks, type RateRow, type Route, type Vendor };

/** Customer prices in USD per minute, as decimal strings. */
export interface Prices {
  /** US price beyond the plan's shared included minutes is this multiple of the vendor's rate. */
  usMultiplier: string;
  /** Answered incoming calls to a toll-free DID. */
  tollFreeInPerMinute: string;
  /** International price is this multiple of the vendor's rate ... */
  intlMultiplier: string;
  /** ... but never less than this. */
  intlMinimumPerMinute: string;
}

/** USD per minute times seconds, as exact cents. */
function centsFor(seconds: number, ratePerMinute: string): Decimal {
  return new Decimal(String(seconds)).times(ratePerMinute).times("100").div("60");
}

/** What a vendor charges us: per answered second, no 30/6, rounded to millionths of a cent. */
export function costCents(answeredSeconds: number, ratePerMinute: string): string {
  return centsFor(answeredSeconds, ratePerMinute).round(6, Decimal.roundHalfUp).toString();
}

/** Customer US price per minute: a multiple of the vendor rate. */
export function usPricePerMinute(
  vendorRatePerMinute: string,
  prices: Pick<Prices, "usMultiplier">,
): string {
  return new Decimal(vendorRatePerMinute).times(prices.usMultiplier).toString();
}

/** Customer international price per minute: a multiple of the vendor rate, with a minimum. */
export function intlPricePerMinute(
  vendorRatePerMinute: string,
  prices: Pick<Prices, "intlMultiplier" | "intlMinimumPerMinute">,
): string {
  const price = new Decimal(vendorRatePerMinute).times(prices.intlMultiplier);
  return (price.gt(prices.intlMinimumPerMinute) ? price : prices.intlMinimumPerMinute).toString();
}

export type Rating =
  | {
      kind: "free";
      billableSeconds: number;
      costCents: string;
      chargeCents: string;
      customerRatePerMinute: string;
      vendorRatePerMinute: string;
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
      customerRatePerMinute: string;
      vendorRatePerMinute: string;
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
  if (input.includedSecondsRemaining < 0 || input.includedSecondsRemaining % 6 !== 0)
    throw new RangeError("Included seconds must be a nonnegative multiple of 6");
  const { leg, prices } = input;
  const billable = billableSeconds(leg.answeredSeconds);

  const free: Rating = {
    kind: "free",
    billableSeconds: billable,
    costCents: "0",
    chargeCents: "0",
    customerRatePerMinute: "0",
    vendorRatePerMinute: "0",
  };
  if (billable === 0) return free;

  if (!leg.external) {
    if (leg.direction === "incoming" && input.didTollFree) {
      return {
        kind: "toll_free_in",
        billableSeconds: billable,
        includedSeconds: 0,
        chargedSeconds: billable,
        costCents: costCents(leg.answeredSeconds, input.tollFreeInCostPerMinute),
        chargeCents: centsFor(billable, prices.tollFreeInPerMinute).toString(),
        customerRatePerMinute: prices.tollFreeInPerMinute,
        vendorRatePerMinute: input.tollFreeInCostPerMinute,
      };
    }
    return free;
  }

  if (!leg.vendor) return { kind: "unrateable", reason: "External leg without a vendor" };
  const route = findRoute(input.decks, leg.callee);
  if (!route) return { kind: "unrateable", reason: "No route for the destination" };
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
      customerRatePerMinute: price,
      vendorRatePerMinute: route.ratePerMinute,
    };
  }

  const price = usPricePerMinute(route.ratePerMinute, prices);
  const included = Math.min(billable, input.includedSecondsRemaining);
  const charged = billable - included;
  return {
    kind: "us",
    billableSeconds: billable,
    includedSeconds: included,
    chargedSeconds: charged,
    costCents: cost,
    chargeCents: centsFor(charged, price).toString(),
    customerRatePerMinute: price,
    vendorRatePerMinute: route.ratePerMinute,
  };
}

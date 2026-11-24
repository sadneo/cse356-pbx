import { intlPricePerMinute, type RateDecks } from "./rating.ts";
import { Decimal } from "./decimal.ts";
import { minimumChargeCents } from "./period.ts";
import {
  numberSubscriptionProducts,
  type PriceList,
  type SubscriptionProduct,
} from "@pbx/contracts/api";

import { rateDecks } from "@pbx/contracts/rates";

export { rateDecks };

/** Version 1 of billing.price_lists, seeded by drizzle/0013_operator_prices.sql. */
export const initialPrices: PriceList = {
  plan: { price: "8.99", includedExtensions: 5, includedUsMinutes: 250 },
  extension: "1.99",
  localNumber: "2.37",
  tollFreeNumber: "3.40",
  internationalCalling: "2.50",
  callRecording: "1.99",
  usage: {
    usPerMinute: "0.02",
    tollFreeInPerMinute: "0.052",
    intlMultiplier: "3",
    intlMinimumPerMinute: "0.05",
  },
};

/** What the DID provider charges us per minute for answered incoming toll-free time. */
export function tollFreeInCostPerMinute(number: string | null): string {
  return number?.startsWith("+44") ? "0.05" : "0.025";
}

/** What the DID provider charges us per number per billing period. */
const numberCosts = { localNumber: "2", tollFreeNumber: "3" };

export const numberProduct = (product: string) =>
  numberSubscriptionProducts.some((value) => value === product);

export const subscriptionDescriptions = {
  plan: "Base plan",
  extension: "Additional extension capacity",
  international_calling: "International calling",
  call_recording: "Call recording",
  local_number: "Local phone number",
  toll_free_number: "Toll-free phone number",
} satisfies Record<SubscriptionProduct, string>;

export function subscriptionPrice(prices: PriceList, product: SubscriptionProduct): string {
  return {
    plan: prices.plan.price,
    extension: prices.extension,
    international_calling: prices.internationalCalling,
    call_recording: prices.callRecording,
    local_number: prices.localNumber,
    toll_free_number: prices.tollFreeNumber,
  }[product];
}

/** Course price ceilings, PROJECT.md section 2. */
export const ceilings = {
  perIncludedExtension: "11.50",
  extension: "11.50",
  localNumber: "3.25",
  tollFreeNumber: "3.50",
  addOn: "4.60",
  usPerMinute: "0.06",
  tollFreeInPerMinute: "0.06",
  intlMultiplier: "6",
  intlMinimumPerMinute: "0.06",
  topUpPer10Extensions: "25",
};

/**
 * Why a price list cannot go live: above a course ceiling. Multiplier and minimum within their
 * ceilings keep every per-prefix price within max(6x vendor rate, $0.06).
 */
export function priceListProblems(prices: PriceList): string[] {
  const problems: string[] = [];
  const atMost = (name: string, price: string, ceiling: Decimal | string) => {
    if (new Decimal(price).gt(ceiling))
      problems.push(`${name} ${price} is above the course ceiling ${ceiling.toString()}`);
  };
  atMost(
    "Plan price",
    prices.plan.price,
    new Decimal(ceilings.perIncludedExtension).times(String(prices.plan.includedExtensions)),
  );
  atMost("Extension", prices.extension, ceilings.extension);
  atMost("Local number", prices.localNumber, ceilings.localNumber);
  atMost("Toll-free number", prices.tollFreeNumber, ceilings.tollFreeNumber);
  atMost("International calling", prices.internationalCalling, ceilings.addOn);
  atMost("Call recording", prices.callRecording, ceilings.addOn);
  atMost("US per minute", prices.usage.usPerMinute, ceilings.usPerMinute);
  atMost(
    "Incoming toll-free per minute",
    prices.usage.tollFreeInPerMinute,
    ceilings.tollFreeInPerMinute,
  );
  atMost("International multiplier", prices.usage.intlMultiplier, ceilings.intlMultiplier);
  atMost(
    "International minimum per minute",
    prices.usage.intlMinimumPerMinute,
    ceilings.intlMinimumPerMinute,
  );
  if (prices.prepaid) {
    atMost("Prepaid top-up", prices.prepaid.topUpPer10Extensions, ceilings.topUpPer10Extensions);
    // A top-up is its own card charge.
    const minimum = new Decimal(minimumChargeCents).div("100");
    if (new Decimal(prices.prepaid.topUpPer10Extensions).lt(minimum))
      problems.push(`Prepaid top-up must be at least ${minimum.toFixed(2)}`);
    // Otherwise a fresh top-up could leave the balance below the threshold.
    if (new Decimal(prices.prepaid.topUpBelow).gte(prices.prepaid.topUpPer10Extensions))
      problems.push("Prepaid top-up threshold must be below the top-up per 10 extensions");
  }

  return problems;
}

/**
 * The lowest price per item that does not lose money: provider cost plus card fees for numbers
 * and incoming toll-free time, the highest vendor rate for US minutes. The base plan's cost is
 * usPerMinute x its included US minutes. Card payments deposit the amount minus 2.9% + $0.30
 * (PROJECT.md section 1).
 */
export function ourCosts(decks: RateDecks = rateDecks) {
  const highestUs = decks.us
    .map((row) => new Decimal(row.ratePerMinute))
    .reduce((highest, rate) => (rate.gt(highest) ? rate : highest));
  const afterFees = (cost: string, fixed = "0") =>
    new Decimal(cost).plus(fixed).div("0.971").round(4, Decimal.roundUp).toFixed();
  const tollFreeIn = ["+18005550999", "+448001234567"]
    .map((number) => new Decimal(tollFreeInCostPerMinute(number)))
    .reduce((highest, cost) => (cost.gt(highest) ? cost : highest));
  return {
    extension: "0",
    localNumber: afterFees(numberCosts.localNumber, "0.30"),
    tollFreeNumber: afterFees(numberCosts.tollFreeNumber, "0.30"),
    internationalCalling: "0",
    callRecording: "0",
    usPerMinute: highestUs.toFixed(),
    tollFreeInPerMinute: afterFees(tollFreeIn.toFixed()),
    intlMultiplier: "1",
  };
}

/** The public price list: customer prices by destination prefix, never the vendor's cost. */
export function catalogView(prices: PriceList, decks: RateDecks) {
  const destinations = [
    ...decks.us.map((row) => ({
      prefix: row.prefix,
      destination: row.destination,
      region: "us" as const,
      pricePerMinute: prices.usage.usPerMinute,
    })),
    ...decks.intl.map((row) => ({
      prefix: row.prefix,
      destination: row.destination,
      region: "international" as const,
      pricePerMinute: intlPricePerMinute(row.ratePerMinute, prices.usage),
    })),
  ];
  return {
    currency: "USD" as const,
    plan: prices.plan,
    extension: prices.extension,
    phoneNumbers: { local: prices.localNumber, tollFree: prices.tollFreeNumber },
    addOns: {
      internationalCalling: prices.internationalCalling,
      callRecording: prices.callRecording,
    },
    usage: {
      usPerMinute: prices.usage.usPerMinute,
      incomingTollFreePerMinute: prices.usage.tollFreeInPerMinute,
    },
    prepaid: prices.prepaid ?? null,
    destinations,
  };
}

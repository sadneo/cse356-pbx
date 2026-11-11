import { readFile } from "node:fs/promises";
import { parse } from "csv-parse/sync";
import { Decimal, decimalString } from "./decimal.ts";
import { intlPricePerMinute, type Prices, type RateDecks, type RateRow } from "./rating.ts";

/**
 * What we charge, in USD per seven-day billing period unless noted, as decimal strings.
 *
 * Priced below the course ceilings so customers comparing providers find us cheaper, while every
 * item still covers its own cost: local numbers cost $1.50 and toll-free numbers $3.00 (+$2.00
 * setup) per 7 days at the DID provider, US minutes cost $0.006 and incoming toll-free $0.025 per
 * minute, and each invoice charge costs 2.9% + $0.30, which the plan price covers. Kept in one
 * place so prices can be adjusted once real customer traffic shows how they compare.
 */
export const pricing = {
  plan: { price: "9.99", includedExtensions: 2, includedUsMinutes: 500 },
  extension: "4.99",
  localNumber: "2.29",
  tollFreeNumber: "3.29",
  internationalCalling: "1.99",
  callRecording: "1.99",
  usage: {
    usPerMinute: "0.02",
    tollFreeInPerMinute: "0.04",
    intlMultiplier: "3",
    intlMinimumPerMinute: "0.03",
  } satisfies Prices,
};

export type Pricing = typeof pricing;

// Course ceilings per billing period (PROJECT.md section 2). Simulated customers' cards decline
// charges above them, and overcharging is disputed with a $15 fee.
const ceilings = {
  perIncludedExtension: "11.50",
  extension: "11.50",
  localNumber: "3.25",
  tollFreeNumber: "3.50",
  addOn: "4.60",
  usPerMinute: "0.06",
  tollFreeInPerMinute: "0.06",
};

/** Refuses to start with a price above a course ceiling; international prices are checked per deck row. */
export function checkCeilings(prices: Pricing): void {
  const over = (price: string, ceiling: Decimal | string) => new Decimal(price).gt(ceiling);
  const planCeiling = new Decimal(ceilings.perIncludedExtension).times(
    String(prices.plan.includedExtensions),
  );
  if (
    over(prices.plan.price, planCeiling) ||
    over(prices.extension, ceilings.extension) ||
    over(prices.localNumber, ceilings.localNumber) ||
    over(prices.tollFreeNumber, ceilings.tollFreeNumber) ||
    over(prices.internationalCalling, ceilings.addOn) ||
    over(prices.callRecording, ceilings.addOn) ||
    over(prices.usage.usPerMinute, ceilings.usPerMinute) ||
    over(prices.usage.tollFreeInPerMinute, ceilings.tollFreeInPerMinute)
  )
    throw new RangeError("A price exceeds its course ceiling");
}

async function readDeck(file: URL): Promise<RateRow[]> {
  // cast: false keeps every value a string, so rates never pass through a JavaScript float.
  const rows: unknown = parse(await readFile(file, "utf8"), {
    columns: true,
    skip_empty_lines: true,
    trim: true,
    cast: false,
  });
  if (!Array.isArray(rows)) throw new Error(`Unreadable rate deck ${file.pathname}`);
  return rows.map((row: Record<string, unknown>) => {
    const { prefix, destination, rate_per_minute: rate } = row;
    if (
      typeof prefix !== "string" ||
      !/^\d+$/.test(prefix) ||
      typeof destination !== "string" ||
      destination === "" ||
      typeof rate !== "string" ||
      !decimalString.test(rate)
    )
      throw new Error(`Invalid rate deck row in ${file.pathname}`);
    return { prefix, destination, ratePerMinute: rate };
  });
}

/** Loads the course vendor rate decks shipped next to the service bundle. */
export async function loadRateDecks(directory: URL): Promise<RateDecks> {
  return {
    us: await readDeck(new URL("us-vendor-rates.csv", directory)),
    intl: await readDeck(new URL("intl-vendor-rates.csv", directory)),
  };
}

/**
 * The public price list. Destinations show the customer's per-minute price by prefix, never the
 * vendor's cost. US destinations use shared included minutes first; every other destination,
 * including non-US +1 countries and US territories, is international.
 */
export function catalogView(prices: Pricing, decks: RateDecks) {
  checkCeilings(prices);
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
    destinations,
  };
}

import { intlPricePerMinute, type Prices, type RateDecks } from "./rating.ts";
import intl from "./rates/intl.json" with { type: "json" };
import us from "./rates/us.json" with { type: "json" };
import { numberSubscriptionProducts, type SubscriptionProduct } from "@pbx/contracts/api";

/** Course PSTN vendor rate decks, in USD per minute. */
export const rateDecks: RateDecks = { us, intl };

/** What we charge, in USD per seven-day billing period unless noted. */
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

/** What the DID provider charges us per minute for answered incoming toll-free time. */
export const tollFreeInCostPerMinute = "0.025";

export const numberProduct = (product: string) =>
  numberSubscriptionProducts.some((value) => value === product);

export const subscriptionCatalog = {
  plan: { price: pricing.plan.price, description: "Base plan" },
  extension: { price: pricing.extension, description: "Additional extension capacity" },
  international_calling: {
    price: pricing.internationalCalling,
    description: "International calling",
  },
  call_recording: { price: pricing.callRecording, description: "Call recording" },
  local_number: { price: pricing.localNumber, description: "Local phone number" },
  toll_free_number: { price: pricing.tollFreeNumber, description: "Toll-free phone number" },
} satisfies Record<SubscriptionProduct, { price: string; description: string }>;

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
};

/** The public price list: customer prices by destination prefix, never the vendor's cost. */
export function catalogView(prices: Pricing, decks: RateDecks) {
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

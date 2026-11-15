import { z } from "zod";
import type { CompetitorPrices } from "@pbx/contracts/api";
import { Decimal } from "./decimal.ts";

const money = z.union([z.string().regex(/^\d+(\.\d+)?$/), z.number().nonnegative().finite()]);
const dollars = (value: z.infer<typeof money>) => new Decimal(String(value)).toFixed();
const cents = (value: number) => new Decimal(String(value)).div("100").toFixed();
const centsAmount = z.number().nonnegative().finite();
const price = z.object({ price: money });

const group3 = z.object({
  products: z.array(
    z.object({
      code: z.string(),
      amount: money,
      product_details: z.object({ included_quantity: z.int().optional() }),
      price_details: z.object({ included_us_seconds: z.int().optional() }),
    }),
  ),
});
const group4 = z.object({
  plan: z.object({
    priceCents: centsAmount,
    includedExtensions: z.int(),
    includedUsMinutes: z.int(),
  }),
  extensionCents: centsAmount,
  localNumberCents: centsAmount,
  tollFreeNumberCents: centsAmount,
  intlCallingCents: centsAmount,
  recordingCents: centsAmount,
  perMinute: z.object({ usPerMin: money, tollFreeInPerMin: money }),
});
const claudey = z.object({
  plan: z.object({ price: money, included_extensions: z.int(), included_us_minutes: z.int() }),
  extension: money,
  local_number: money,
  toll_free_number: money,
  international_addon: money,
  recording_addon: money,
  us_per_minute: money,
  incoming_toll_free: z.object({ US: money }),
});
const bat = z.object({
  data: z.object({
    plan: z.object({ price: money, included_extensions: z.int(), included_us_minutes: z.int() }),
    extension: price,
    local_number: price,
    tollfree_number: price,
    international_addon: price,
    recording_addon: price,
    us_overage_per_minute: money,
    incoming_tollfree_per_minute: money,
  }),
});

/** Each group's public pricing endpoint, turned into our fields. All price per 7-day period. */
export const competitors: {
  group: string;
  path: string;
  normalize: (body: unknown) => CompetitorPrices;
}[] = [
  {
    group: "group-3",
    path: "/v1/catalog",
    normalize: (body) => {
      const products = group3.parse(body).products;
      const product = (code: string) => products.find((row) => row.code === code);
      const amount = (code: string) => {
        const row = product(code);
        return row ? dollars(row.amount) : null;
      };
      const plan = product("plan_standard");
      const seconds = plan?.price_details.included_us_seconds;
      return {
        plan: {
          price: amount("plan_standard"),
          includedExtensions: plan?.product_details.included_quantity ?? null,
          includedUsMinutes: seconds === undefined ? null : Math.floor(seconds / 60),
        },
        extension: amount("extension"),
        localNumber: amount("number_local"),
        tollFreeNumber: amount("number_toll_free"),
        internationalCalling: amount("international_calling"),
        callRecording: amount("call_recording"),
        usPerMinute: null,
        tollFreeInPerMinute: null,
      };
    },
  },
  {
    group: "group-4",
    path: "/billing/prices",
    normalize: (body) => {
      const data = group4.parse(body);
      return {
        plan: {
          price: cents(data.plan.priceCents),
          includedExtensions: data.plan.includedExtensions,
          includedUsMinutes: data.plan.includedUsMinutes,
        },
        extension: cents(data.extensionCents),
        localNumber: cents(data.localNumberCents),
        tollFreeNumber: cents(data.tollFreeNumberCents),
        internationalCalling: cents(data.intlCallingCents),
        callRecording: cents(data.recordingCents),
        usPerMinute: dollars(data.perMinute.usPerMin),
        tollFreeInPerMinute: dollars(data.perMinute.tollFreeInPerMin),
      };
    },
  },
  {
    group: "claudey-meatballs",
    path: "/prices",
    normalize: (body) => {
      const data = claudey.parse(body);
      return {
        plan: {
          price: dollars(data.plan.price),
          includedExtensions: data.plan.included_extensions,
          includedUsMinutes: data.plan.included_us_minutes,
        },
        extension: dollars(data.extension),
        localNumber: dollars(data.local_number),
        tollFreeNumber: dollars(data.toll_free_number),
        internationalCalling: dollars(data.international_addon),
        callRecording: dollars(data.recording_addon),
        usPerMinute: dollars(data.us_per_minute),
        tollFreeInPerMinute: dollars(data.incoming_toll_free.US),
      };
    },
  },
  {
    group: "bat",
    path: "/api/pricing",
    normalize: (body) => {
      const data = bat.parse(body).data;
      return {
        plan: {
          price: dollars(data.plan.price),
          includedExtensions: data.plan.included_extensions,
          includedUsMinutes: data.plan.included_us_minutes,
        },
        extension: dollars(data.extension.price),
        localNumber: dollars(data.local_number.price),
        tollFreeNumber: dollars(data.tollfree_number.price),
        internationalCalling: dollars(data.international_addon.price),
        callRecording: dollars(data.recording_addon.price),
        usPerMinute: dollars(data.us_overage_per_minute),
        tollFreeInPerMinute: dollars(data.incoming_tollfree_per_minute),
      };
    },
  },
];

export const competitorUrl = (group: string, path: string) =>
  `https://${group}.cse356.compas.cs.stonybrook.edu${path}`;

const maxBytes = 1024 * 1024;

/** Reads at most 1 MB so a hostile or broken server cannot exhaust memory. */
export async function readJson(response: Response): Promise<unknown> {
  if (!response.body) throw new Error("Empty response");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      throw new Error("Response is larger than 1 MB");
    }
    chunks.push(value);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function reason(error: unknown) {
  if (error instanceof z.ZodError) return "Unexpected response format";
  if (error instanceof SyntaxError) return "Response is not JSON";
  if (error instanceof Error && error.name === "TimeoutError") return "Timed out after 5 seconds";
  return error instanceof Error ? error.message.slice(0, 200) : "Request failed";
}

/** Fetches every group live; one failing group never fails the others. */
export async function fetchCompetitors(fetcher: typeof fetch = fetch) {
  const groups = await Promise.all(
    competitors.map(async ({ group, path, normalize }) => {
      const url = competitorUrl(group, path);
      const fetchedAt = new Date().toISOString();
      try {
        const response = await fetcher(url, {
          redirect: "error",
          signal: AbortSignal.timeout(5000),
          headers: { accept: "application/json" },
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return { group, url, fetchedAt, prices: normalize(await readJson(response)), error: null };
      } catch (error) {
        return { group, url, fetchedAt, prices: null, error: reason(error) };
      }
    }),
  );
  return { groups };
}

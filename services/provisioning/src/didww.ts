import { ORPCError } from "@orpc/server";
import { z } from "zod";
import {
  e164,
  type availableNumberSchema,
  type numberKind,
  type numberSearchSchema,
} from "@pbx/contracts/api";

type NumberKind = z.infer<typeof numberKind>;
type AvailableNumber = z.infer<typeof availableNumberSchema>;
type SearchInput = z.output<typeof numberSearchSchema>;

const resource = <T extends z.ZodType>(type: string, attributes: T) =>
  z.object({ id: z.string().min(1), type: z.literal(type), attributes });

const list = <T extends z.ZodType>(item: T) =>
  z.object({
    data: z.array(item),
    links: z.object({ next: z.string().nullable().optional() }).optional(),
  });

const countries = list(resource("countries", z.object({})));
const groupTypes = list(resource("did_group_types", z.object({ name: z.string() })));
const groups = list(
  resource("did_groups", z.object({ prefix: z.string().regex(/^\d+$/), area_name: z.string() })),
);
const availableDids = list(
  resource(
    "available_dids",
    z.object({
      number: z
        .string()
        .transform((digits) => `+${digits}`)
        .pipe(e164),
    }),
  ),
);

const typeNames: Record<NumberKind, string> = { local: "Local", toll_free: "Toll-free" };

export function didwwClient({
  baseUrl,
  apiKey,
  fetch = globalThis.fetch,
}: {
  baseUrl: string;
  apiKey: string;
  fetch?: typeof globalThis.fetch;
}) {
  const countryIds = new Map<string, string>();
  let types: z.infer<typeof groupTypes> | undefined;

  async function get<T extends z.ZodType>(
    path: string,
    query: Record<string, string>,
    schema: T,
    signal: AbortSignal,
  ): Promise<z.infer<T>> {
    signal.throwIfAborted();
    const search = new URLSearchParams(query).toString();
    const response = await fetch(`${baseUrl}/${path}${search ? `?${search}` : ""}`, {
      headers: { "api-key": apiKey, accept: "application/vnd.api+json" },
      signal,
    }).catch(() => {
      throw new ORPCError("BAD_GATEWAY", { message: "DID provider is unreachable" });
    });
    if (!response.ok)
      throw new ORPCError("BAD_GATEWAY", {
        message: `DID provider request failed with HTTP ${response.status}`,
      });
    const parsed = schema.safeParse(await response.json().catch(() => undefined));
    if (!parsed.success)
      throw new ORPCError("BAD_GATEWAY", { message: "Unexpected DID provider response" });
    return parsed.data;
  }

  async function searchAvailable(input: SearchInput): Promise<AvailableNumber[]> {
    const signal = AbortSignal.timeout(10_000);
    try {
      return await search(input, signal);
    } catch (error) {
      if (signal.aborted)
        throw new ORPCError("BAD_GATEWAY", { message: "DID provider search timed out" });
      throw error;
    }
  }

  async function search(input: SearchInput, signal: AbortSignal): Promise<AvailableNumber[]> {
    let country = countryIds.get(input.country);
    if (!country) {
      country = (await get("countries", { "filter[iso]": input.country }, countries, signal))
        .data[0]?.id;
      if (country) countryIds.set(input.country, country);
    }
    if (!country) return [];
    if (!types) {
      const response = await get("did_group_types", {}, groupTypes, signal);
      if (response.data.length) types = response;
    }
    const type = types?.data.find((row) => row.attributes.name === typeNames[input.kind])?.id;
    if (!type) {
      types = undefined;
      return [];
    }
    const results: AvailableNumber[] = [];
    const city = input.city?.toLowerCase();
    let page = 1;
    let hasNext: boolean;
    do {
      const matching = await get(
        "did_groups",
        {
          "filter[country.id]": country,
          "filter[did_group_type.id]": type,
          "page[size]": "100",
          ...(input.areaCode && { "filter[prefix]": input.areaCode }),
          ...(page > 1 && { "page[number]": String(page) }),
        },
        groups,
        signal,
      );
      for (const group of matching.data) {
        if (results.length >= input.limit) break;
        if (city && !group.attributes.area_name.toLowerCase().includes(city)) continue;
        const offers = await get(
          "available_dids",
          { "filter[did_group.id]": group.id },
          availableDids,
          signal,
        );
        for (const offer of offers.data.slice(0, input.limit - results.length))
          results.push({
            number: offer.attributes.number,
            kind: input.kind,
            country: input.country,
            areaCode: group.attributes.prefix,
            areaName: group.attributes.area_name,
          });
      }
      hasNext = Boolean(matching.links?.next);
      page++;
    } while (hasNext && results.length < input.limit);
    return results;
  }

  return { searchAvailable };
}

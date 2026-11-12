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

const list = <T extends z.ZodType>(item: T) => z.object({ data: z.array(item) });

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

function cached<K, V>(load: (key: K) => Promise<V>): (key: K) => Promise<V> {
  const values = new Map<K, Promise<V>>();
  return (key) => {
    let value = values.get(key);
    if (!value) {
      value = load(key);
      values.set(key, value);
      value.catch(() => values.delete(key));
    }
    return value;
  };
}

export function didwwClient({
  baseUrl,
  apiKey,
  fetch = globalThis.fetch,
}: {
  baseUrl: string;
  apiKey: string;
  fetch?: typeof globalThis.fetch;
}) {
  async function get<T extends z.ZodType>(
    path: string,
    query: Record<string, string>,
    schema: T,
  ): Promise<z.infer<T>> {
    const search = new URLSearchParams(query).toString();
    const response = await fetch(`${baseUrl}/${path}${search ? `?${search}` : ""}`, {
      headers: { "api-key": apiKey, accept: "application/vnd.api+json" },
      signal: AbortSignal.timeout(10_000),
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

  const countryId = cached(
    async (iso: string) => (await get("countries", { "filter[iso]": iso }, countries)).data[0]?.id,
  );
  const typeId = cached(
    async (kind: NumberKind) =>
      (await get("did_group_types", {}, groupTypes)).data.find(
        (row) => row.attributes.name === typeNames[kind],
      )?.id,
  );

  async function searchAvailable(input: SearchInput): Promise<AvailableNumber[]> {
    const [country, type] = await Promise.all([countryId(input.country), typeId(input.kind)]);
    if (!country || !type) return [];
    const matching = await get(
      "did_groups",
      {
        "filter[country.id]": country,
        "filter[did_group_type.id]": type,
        "page[size]": "100",
        ...(input.areaCode && { "filter[prefix]": input.areaCode }),
      },
      groups,
    );
    const results: AvailableNumber[] = [];
    const city = input.city?.toLowerCase();
    const inCity = matching.data.filter(
      (group) => !city || group.attributes.area_name.toLowerCase().includes(city),
    );
    for (const group of inCity) {
      if (results.length >= input.limit) break;
      const offers = await get(
        "available_dids",
        { "filter[did_group.id]": group.id },
        availableDids,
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
    return results;
  }

  return { searchAvailable };
}

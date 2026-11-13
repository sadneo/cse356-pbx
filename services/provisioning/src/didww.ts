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
const providerNumber = z
  .string()
  .transform((digits) => `+${digits}`)
  .pipe(e164);
const availableDid = resource("available_dids", z.object({ number: providerNumber }));
const availableDids = list(availableDid);
const identifier = (type: string) => z.object({ type: z.literal(type), id: z.string().min(1) });
const relation = (type: string) => z.object({ data: identifier(type) });
const offerDetail = z.object({
  data: availableDid.extend({
    relationships: z.object({ did_group: relation("did_groups") }),
  }),
});
const groupDetail = z.object({
  data: resource("did_groups", z.object({ features: z.array(z.string()) })).extend({
    meta: z.object({ needs_registration: z.boolean() }),
    relationships: z.object({
      did_group_type: relation("did_group_types"),
      stock_keeping_units: z.object({ data: z.array(identifier("stock_keeping_units")).length(1) }),
    }),
  }),
});
const providerOrder = resource(
  "orders",
  z.object({
    status: z.enum(["pending", "completed", "canceled"]),
    external_reference_id: z.string(),
  }),
);
const orderResult = z.object({ data: providerOrder });
const did = resource(
  "dids",
  z.object({
    number: providerNumber,
    blocked: z.boolean(),
    terminated: z.boolean(),
    awaiting_registration: z.boolean(),
  }),
).extend({
  relationships: z.object({
    order: relation("orders"),
    voice_in_trunk: z.object({ data: identifier("voice_in_trunks").nullable() }),
  }),
});
const trunkResult = z.object({ data: resource("voice_in_trunks", z.object({})) });
const lifecycleDid = did.extend({
  attributes: did.shape.attributes.extend({
    expires_at: z.iso.datetime({ offset: true }),
    billing_cycles_count: z.int().nonnegative().nullable(),
  }),
});

export class DidwwRequestError extends ORPCError<"BAD_GATEWAY", undefined> {
  constructor(readonly httpStatus: number) {
    super("BAD_GATEWAY", { message: `DID provider request failed with HTTP ${httpStatus}` });
  }
}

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

  async function request<T extends z.ZodType>(
    method: "GET" | "POST" | "PATCH",
    path: string,
    query: Record<string, string>,
    schema: T,
    signal: AbortSignal,
    body?: unknown,
  ): Promise<z.infer<T>> {
    signal.throwIfAborted();
    const search = new URLSearchParams(query).toString();
    const response = await fetch(`${baseUrl}/${path}${search ? `?${search}` : ""}`, {
      method,
      headers: {
        "api-key": apiKey,
        accept: "application/vnd.api+json",
        ...(body ? { "content-type": "application/vnd.api+json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal,
    }).catch(() => {
      throw new ORPCError("BAD_GATEWAY", { message: "DID provider is unreachable" });
    });
    if (!response.ok) throw new DidwwRequestError(response.status);
    const parsed = schema.safeParse(await response.json().catch(() => undefined));
    if (!parsed.success)
      throw new ORPCError("BAD_GATEWAY", { message: "Unexpected DID provider response" });
    return parsed.data;
  }

  const get = <T extends z.ZodType>(
    path: string,
    query: Record<string, string>,
    schema: T,
    signal = AbortSignal.timeout(10_000),
  ) => request("GET", path, query, schema, signal);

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
            availableDidId: offer.id,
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

  return {
    getDid: async (didId: string) =>
      (
        await get(
          `dids/${encodeURIComponent(didId)}`,
          { include: "order,voice_in_trunk" },
          z.object({ data: lifecycleDid }),
        )
      ).data,
    setRenewal: async (didId: string, renew: boolean) =>
      (
        await request(
          "PATCH",
          `dids/${encodeURIComponent(didId)}`,
          { include: "order,voice_in_trunk" },
          z.object({ data: lifecycleDid }),
          AbortSignal.timeout(10_000),
          {
            data: {
              id: didId,
              type: "dids",
              attributes: { terminated: !renew, billing_cycles_count: renew ? null : 0 },
            },
          },
        )
      ).data,
    disconnectDid: async (didId: string) =>
      (
        await request(
          "PATCH",
          `dids/${encodeURIComponent(didId)}`,
          { include: "order,voice_in_trunk" },
          z.object({ data: lifecycleDid }),
          AbortSignal.timeout(10_000),
          {
            data: { id: didId, type: "dids", relationships: { voice_in_trunk: { data: null } } },
          },
        )
      ).data,
    findOrders: async (reference: string) => {
      const matches: z.infer<typeof providerOrder>[] = [];
      let page = 1;
      let next = true;
      const signal = AbortSignal.timeout(10_000);
      while (next) {
        const result = await request(
          "GET",
          "orders",
          {
            "filter[external_reference_id]": reference,
            "page[number]": String(page),
            "page[size]": "100",
          },
          list(providerOrder),
          signal,
        );
        matches.push(
          ...result.data.filter((order) => order.attributes.external_reference_id === reference),
        );
        next = Boolean(result.links?.next);
        page++;
      }
      return matches;
    },
    searchAvailable,
    resolveOffer: async (availableDidId: string) => {
      const offer = (
        await get(`available_dids/${encodeURIComponent(availableDidId)}`, {}, offerDetail)
      ).data;
      if (offer.id !== availableDidId)
        throw new ORPCError("BAD_GATEWAY", { message: "Unexpected provider inventory item" });
      const [group, types] = await Promise.all([
        get(
          `did_groups/${encodeURIComponent(offer.relationships.did_group.data.id)}`,
          {},
          groupDetail,
        ),
        get("did_group_types", {}, groupTypes),
      ]);
      if (group.data.id !== offer.relationships.did_group.data.id)
        throw new ORPCError("BAD_GATEWAY", { message: "Unexpected provider number group" });
      const type = types.data.find(
        (row) => row.id === group.data.relationships.did_group_type.data.id,
      );
      const kind = (Object.keys(typeNames) as NumberKind[]).find(
        (kind) => typeNames[kind] === type?.attributes.name,
      );
      if (
        !kind ||
        group.data.meta.needs_registration ||
        !group.data.attributes.features.includes("voice_in")
      )
        throw new ORPCError("BAD_REQUEST", {
          message: "This number is not supported for purchase",
        });
      return {
        number: offer.attributes.number,
        kind,
        skuId: group.data.relationships.stock_keeping_units.data[0]!.id,
      };
    },
    verifyTrunk: async (trunkId: string) => {
      const trunk = await get(`voice_in_trunks/${encodeURIComponent(trunkId)}`, {}, trunkResult);
      if (trunk.data.id !== trunkId)
        throw new ORPCError("BAD_GATEWAY", { message: "Unexpected provider trunk" });
    },
    placeOrder: async (input: { requestId: string; availableDidId: string; skuId: string }) =>
      (
        await request("POST", "orders", {}, orderResult, AbortSignal.timeout(10_000), {
          data: {
            type: "orders",
            attributes: {
              external_reference_id: input.requestId,
              allow_back_ordering: false,
              items: [
                {
                  type: "did_order_items",
                  attributes: { sku_id: input.skuId, available_did_id: input.availableDidId },
                },
              ],
            },
          },
        })
      ).data,
    getOrder: async (orderId: string) =>
      (await get(`orders/${encodeURIComponent(orderId)}`, {}, orderResult)).data,
    orderDids: async (orderId: string) =>
      (
        await get(
          "dids",
          { "filter[order.id]": orderId, include: "order,voice_in_trunk" },
          list(did),
        )
      ).data,
    routeDid: async (didId: string, trunkId: string) =>
      (
        await request(
          "PATCH",
          `dids/${encodeURIComponent(didId)}`,
          { include: "order,voice_in_trunk" },
          z.object({ data: did }),
          AbortSignal.timeout(10_000),
          {
            data: {
              type: "dids",
              id: didId,
              relationships: { voice_in_trunk: { data: { type: "voice_in_trunks", id: trunkId } } },
            },
          },
        )
      ).data,
  };
}

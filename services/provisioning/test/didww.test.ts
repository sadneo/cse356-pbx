import { expect, test, vi } from "vitest";
import { didwwClient } from "../src/didww.ts";

function fakeDidww(routes: Record<string, unknown>, status = 200) {
  const requests: string[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const key = decodeURIComponent(`${url.pathname.replace("/v3/", "")}${url.search}`);
    requests.push(key);
    expect(new Headers(init?.headers).get("api-key")).toBe("test-key");
    const body = routes[key];
    if (body === undefined) return new Response("{}", { status: 404 });
    return body instanceof Response ? body : new Response(JSON.stringify(body), { status });
  };
  return {
    client: didwwClient({ baseUrl: "https://didww.test/v3", apiKey: "test-key", fetch }),
    requests,
  };
}

const metadata = {
  "countries?filter[iso]=US": {
    data: [{ id: "us", type: "countries", attributes: { iso: "US", name: "United States" } }],
  },
  did_group_types: {
    data: [
      { id: "local", type: "did_group_types", attributes: { name: "Local" } },
      { id: "tf", type: "did_group_types", attributes: { name: "Toll-free" } },
      { id: "national", type: "did_group_types", attributes: { name: "National" } },
    ],
  },
};

const group = (id: string, prefix: string, area: string) => ({
  id,
  type: "did_groups",
  attributes: { prefix, area_name: area, features: ["voice_in"], is_metered: false },
});
const offers = (...numbers: string[]) => ({
  data: numbers.map((number, i) => ({
    id: `offer-${i}`,
    type: "available_dids",
    attributes: { number },
  })),
});

test("searches matching groups, then their available numbers, returning E.164 numbers up to the limit", async () => {
  const { client, requests } = fakeDidww({
    ...metadata,
    "did_groups?filter[country.id]=us&filter[did_group_type.id]=local&page[size]=100": {
      data: [group("g631", "631", "Stony Brook"), group("g212", "212", "New York")],
    },
    "available_dids?filter[did_group.id]=g631": offers("16318981125", "16313885899"),
    "available_dids?filter[did_group.id]=g212": offers("12125550100", "12125550101"),
  });
  const result = await client.searchAvailable({ country: "US", kind: "local", limit: 3 });
  expect(result).toEqual([
    {
      availableDidId: "offer-0",
      number: "+16318981125",
      kind: "local",
      country: "US",
      areaCode: "631",
      areaName: "Stony Brook",
    },
    {
      availableDidId: "offer-1",
      number: "+16313885899",
      kind: "local",
      country: "US",
      areaCode: "631",
      areaName: "Stony Brook",
    },
    {
      availableDidId: "offer-0",
      number: "+12125550100",
      kind: "local",
      country: "US",
      areaCode: "212",
      areaName: "New York",
    },
  ]);
  await client.searchAvailable({ country: "US", kind: "local", limit: 1 });
  expect(requests.filter((path) => path === "did_group_types")).toHaveLength(1);
});

test("area code and toll-free searches filter the provider's groups", async () => {
  const { client } = fakeDidww({
    ...metadata,
    "did_groups?filter[country.id]=us&filter[did_group_type.id]=tf&page[size]=100&filter[prefix]=800":
      {
        data: [group("g800", "800", "Toll-free")],
      },
    "available_dids?filter[did_group.id]=g800": offers("18005550100"),
  });
  expect(
    await client.searchAvailable({ country: "US", kind: "toll_free", areaCode: "800", limit: 20 }),
  ).toEqual([
    {
      availableDidId: "offer-0",
      number: "+18005550100",
      kind: "toll_free",
      country: "US",
      areaCode: "800",
      areaName: "Toll-free",
    },
  ]);
});

test("city search matches part of the area name regardless of case", async () => {
  const { client, requests } = fakeDidww({
    ...metadata,
    "did_groups?filter[country.id]=us&filter[did_group_type.id]=local&page[size]=100": {
      data: [group("g631", "631", "Stony Brook"), group("g212", "212", "New York")],
    },
    "available_dids?filter[did_group.id]=g212": offers("12125550100"),
  });
  expect(
    await client.searchAvailable({ country: "US", kind: "local", city: "york", limit: 20 }),
  ).toEqual([
    {
      availableDidId: "offer-0",
      number: "+12125550100",
      kind: "local",
      country: "US",
      areaCode: "212",
      areaName: "New York",
    },
  ]);
  expect(requests).not.toContain("available_dids?filter[did_group.id]=g631");
});

test("countries the provider does not serve return no numbers", async () => {
  const { client } = fakeDidww({ ...metadata, "countries?filter[iso]=FR": { data: [] } });
  expect(await client.searchAvailable({ country: "FR", kind: "local", limit: 20 })).toEqual([]);
});

test("provider failures and unexpected responses surface as a bad gateway, never as bad numbers", async () => {
  const failing = fakeDidww(metadata, 401);
  await expect(
    failing.client.searchAvailable({ country: "US", kind: "local", limit: 1 }),
  ).rejects.toMatchObject({
    status: 502,
  });
  const malformed = fakeDidww({
    ...metadata,
    "did_groups?filter[country.id]=us&filter[did_group_type.id]=local&page[size]=100": {
      data: [group("g631", "631", "Stony Brook")],
    },
    "available_dids?filter[did_group.id]=g631": offers("not-a-number"),
  });
  await expect(
    malformed.client.searchAvailable({ country: "US", kind: "local", limit: 1 }),
  ).rejects.toMatchObject({
    status: 502,
  });
  const notJson = fakeDidww({
    ...metadata,
    "countries?filter[iso]=US": new Response("<html>Bad gateway</html>"),
  });
  await expect(
    notJson.client.searchAvailable({ country: "US", kind: "local", limit: 1 }),
  ).rejects.toMatchObject({ status: 502 });
});

test("a failed provider lookup is not cached, so the next search retries it", async () => {
  const routes: Record<string, unknown> = {
    ...metadata,
    "countries?filter[iso]=US": new Response("{}", { status: 503 }),
    "did_groups?filter[country.id]=us&filter[did_group_type.id]=local&page[size]=100": {
      data: [],
    },
  };
  const { client } = fakeDidww(routes);
  await expect(
    client.searchAvailable({ country: "US", kind: "local", limit: 1 }),
  ).rejects.toMatchObject({ status: 502 });
  routes["countries?filter[iso]=US"] = metadata["countries?filter[iso]=US"];
  expect(await client.searchAvailable({ country: "US", kind: "local", limit: 1 })).toEqual([]);
});

test("city search continues onto the next group page", async () => {
  const { client, requests } = fakeDidww({
    ...metadata,
    "did_groups?filter[country.id]=us&filter[did_group_type.id]=local&page[size]=100": {
      data: [group("g631", "631", "Stony Brook")],
      links: { next: "https://didww.test/v3/did_groups?page[number]=2" },
    },
    "did_groups?filter[country.id]=us&filter[did_group_type.id]=local&page[size]=100&page[number]=2":
      {
        data: [group("g212", "212", "New York")],
        links: { next: null },
      },
    "available_dids?filter[did_group.id]=g212": offers("12125550100"),
  });
  expect(
    await client.searchAvailable({ country: "US", kind: "local", city: "york", limit: 1 }),
  ).toMatchObject([{ availableDidId: "offer-0", number: "+12125550100" }]);
  expect(requests).not.toContain("available_dids?filter[did_group.id]=g631");
});

test("empty country lookups are retried and group types are shared between kinds", async () => {
  const routes: Record<string, unknown> = {
    ...metadata,
    "countries?filter[iso]=US": { data: [] },
    "did_groups?filter[country.id]=us&filter[did_group_type.id]=local&page[size]=100": { data: [] },
    "did_groups?filter[country.id]=us&filter[did_group_type.id]=tf&page[size]=100": { data: [] },
  };
  const { client, requests } = fakeDidww(routes);
  expect(await client.searchAvailable({ country: "US", kind: "local", limit: 1 })).toEqual([]);
  routes["countries?filter[iso]=US"] = metadata["countries?filter[iso]=US"];
  await client.searchAvailable({ country: "US", kind: "local", limit: 1 });
  await client.searchAvailable({ country: "US", kind: "toll_free", limit: 1 });
  expect(requests.filter((path) => path === "countries?filter[iso]=US")).toHaveLength(2);
  expect(requests.filter((path) => path === "did_group_types")).toHaveLength(1);
});

test("the search shares one deadline across provider requests", async () => {
  const { client } = fakeDidww({
    ...metadata,
    "did_groups?filter[country.id]=us&filter[did_group_type.id]=local&page[size]=100": { data: [] },
  });
  const controller = new AbortController();
  const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(controller.signal);
  try {
    await client.searchAvailable({ country: "US", kind: "local", limit: 1 });
    expect(timeout).toHaveBeenCalledExactlyOnceWith(10_000);
    controller.abort();
    await expect(
      client.searchAvailable({ country: "US", kind: "local", limit: 1 }),
    ).rejects.toMatchObject({ status: 502, message: "DID provider search timed out" });
  } finally {
    timeout.mockRestore();
  }
});

test("purchase checks reuse cached group types and refetch only an unknown type", async () => {
  const offer = (id: string, groupId: string) => ({
    data: {
      id,
      type: "available_dids",
      attributes: { number: "16315550100" },
      relationships: { did_group: { data: { type: "did_groups", id: groupId } } },
    },
  });
  const groupDetail = (id: string, typeId: string) => ({
    data: {
      id,
      type: "did_groups",
      attributes: { features: ["voice_in"] },
      meta: { needs_registration: false },
      relationships: {
        did_group_type: { data: { type: "did_group_types", id: typeId } },
        stock_keeping_units: { data: [{ type: "stock_keeping_units", id: `sku-${id}` }] },
      },
    },
  });
  const routes: Record<string, unknown> = {
    ...metadata,
    "available_dids/offer-a": offer("offer-a", "g631"),
    "did_groups/g631": groupDetail("g631", "local"),
    "available_dids/offer-b": offer("offer-b", "g800"),
    "did_groups/g800": groupDetail("g800", "tf-new"),
  };
  const { client, requests } = fakeDidww(routes);
  expect(await client.resolveOffer("offer-a")).toMatchObject({ kind: "local", skuId: "sku-g631" });
  expect(await client.resolveOffer("offer-a")).toMatchObject({ kind: "local" });
  expect(requests.filter((path) => path === "did_group_types")).toHaveLength(1);
  routes["did_group_types"] = {
    data: [{ id: "tf-new", type: "did_group_types", attributes: { name: "Toll-free" } }],
  };
  expect(await client.resolveOffer("offer-b")).toMatchObject({ kind: "toll_free" });
  expect(requests.filter((path) => path === "did_group_types")).toHaveLength(2);
});

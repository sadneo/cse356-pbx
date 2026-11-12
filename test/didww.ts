import { createServer } from "node:http";
import { randomUUID } from "node:crypto";

export function didwwFixture() {
  const offers = new Map([
    ["offer-local", { number: "16315550123", group: "local" }],
    ["offer-second", { number: "16315550124", group: "local" }],
    ["offer-third", { number: "16315550125", group: "local" }],
    ["offer-national", { number: "12016336004", group: "national" }],
  ]);
  const orders = new Map<
    string,
    { id: string; reference: string; offerId: string; status: string }
  >();
  const dids = new Map<
    string,
    {
      id: string;
      number: string;
      orderId: string;
      trunkId: string | null;
      terminated: boolean;
      cycles: number | null;
      expiresAt: string;
      blocked: boolean;
    }
  >();
  const sold = new Set<string>();
  const flags = {
    pending: false,
    dropOrderResponse: false,
    dropBeforeOrder: false,
    rejectOrders: false,
    failRouting: false,
    trunkAvailable: true,
    failLifecycle: false,
    dropLifecycleResponse: false,
  };
  let orderPosts = 0;
  const link = (type: string, id: string) => ({ data: { type, id } });
  const orderData = (order: { id: string; status: string; reference: string }) => ({
    id: order.id,
    type: "orders",
    attributes: { status: order.status, external_reference_id: order.reference },
  });
  const didData = (did: {
    id: string;
    number: string;
    orderId: string;
    trunkId: string | null;
    terminated: boolean;
    cycles: number | null;
    expiresAt: string;
    blocked: boolean;
  }) => ({
    id: did.id,
    type: "dids",
    attributes: {
      number: did.number,
      blocked: did.blocked,
      terminated: did.terminated,
      billing_cycles_count: did.cycles,
      expires_at: did.expiresAt,
      awaiting_registration: false,
    },
    relationships: {
      order: link("orders", did.orderId),
      voice_in_trunk: did.trunkId ? link("voice_in_trunks", did.trunkId) : { data: null },
    },
  });
  const groupData = (kind: string) => ({
    id: kind,
    type: "did_groups",
    attributes: { prefix: "631", area_name: "Test area", features: ["voice_in"] },
    meta: { needs_registration: false },
    relationships: {
      did_group_type: link("did_group_types", kind),
      stock_keeping_units: { data: [{ type: "stock_keeping_units", id: `sku-${kind}` }] },
    },
  });
  function complete(orderId: string) {
    const order = orders.get(orderId);
    const offer = order && offers.get(order.offerId);
    if (!order || !offer) throw new Error("Unknown fixture order");
    order.status = "completed";
    if (![...dids.values()].some((did) => did.orderId === orderId)) {
      const did = {
        id: `did-${randomUUID()}`,
        number: offer.number,
        orderId,
        trunkId: null,
        terminated: false,
        cycles: null,
        expiresAt: new Date(Date.now() + 7 * 86_400_000).toISOString(),
        blocked: false,
      };
      dids.set(did.id, did);
    }
  }
  const server = createServer(async (request, response) => {
    const reply = (status: number, body: unknown) => {
      response
        .writeHead(status, { "content-type": "application/vnd.api+json" })
        .end(JSON.stringify(body));
    };
    if (request.headers["api-key"] !== "integration-only-didww-key") {
      reply(401, {});
      return;
    }
    const url = new URL(request.url ?? "/", "http://didww.test");
    const parts = url.pathname.split("/");
    const resource = parts[2];
    const id = parts[3];
    if (request.method === "GET") {
      if (resource === "countries") {
        reply(200, { data: [{ type: "countries", id: "us", attributes: {} }] });
        return;
      }
      if (resource === "did_group_types") {
        reply(200, {
          data: [
            ["local", "Local"],
            ["national", "National"],
          ].map(([id, name]) => ({ id, type: "did_group_types", attributes: { name } })),
        });
        return;
      }
      if (resource === "did_groups") {
        reply(200, {
          data: id
            ? groupData(id)
            : [groupData(url.searchParams.get("filter[did_group_type.id]") ?? "local")],
        });
        return;
      }
      if (resource === "voice_in_trunks" && id === "trunk-test" && flags.trunkAvailable) {
        reply(200, { data: { id, type: "voice_in_trunks", attributes: {} } });
        return;
      }
      if (resource === "available_dids") {
        const offerData = (id: string, offer: { number: string; group: string }) => ({
          id,
          type: "available_dids",
          attributes: { number: offer.number },
          relationships: { did_group: link("did_groups", offer.group) },
        });
        const offer = id ? offers.get(id) : undefined;
        if (id && offer && !sold.has(id)) {
          reply(200, { data: offerData(id, offer) });
          return;
        }
        if (!id) {
          reply(200, {
            data: [...offers]
              .filter(
                ([key, value]) =>
                  !sold.has(key) && value.group === url.searchParams.get("filter[did_group.id]"),
              )
              .map(([key, value]) => offerData(key, value)),
          });
          return;
        }
      }
      if (resource === "orders" && id && orders.has(id)) {
        reply(200, { data: orderData(orders.get(id)!) });
        return;
      }
      if (resource === "orders" && !id) {
        reply(200, {
          data: [...orders.values()]
            .filter(
              (order) => order.reference === url.searchParams.get("filter[external_reference_id]"),
            )
            .map(orderData),
        });
        return;
      }
      if (resource === "dids") {
        if (id) {
          const did = dids.get(id);
          reply(did ? 200 : 404, did ? { data: didData(did) } : {});
          return;
        }
        reply(200, {
          data: [...dids.values()]
            .filter((did) => did.orderId === url.searchParams.get("filter[order.id]"))
            .map(didData),
        });
        return;
      }
      reply(404, {});
      return;
    }
    const chunks = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString()) as {
      data: {
        id?: string;
        type: string;
        attributes?: {
          external_reference_id: string;
          items: { type: string; attributes: { sku_id: string; available_did_id: string } }[];
          terminated?: boolean;
          billing_cycles_count?: number | null;
        };
        relationships?: { voice_in_trunk: { data: { id: string } | null } };
      };
    };
    if (resource === "orders" && request.method === "POST") {
      orderPosts++;
      if (flags.dropBeforeOrder) {
        response.destroy();
        return;
      }
      if (flags.rejectOrders) {
        reply(402, {});
        return;
      }
      const attributes = body.data.attributes;
      const item = attributes?.items[0];
      const offerId = item?.attributes.available_did_id ?? "";
      const offer = offers.get(offerId);
      if (
        !attributes ||
        !offer ||
        sold.has(offerId) ||
        item?.attributes.sku_id !== `sku-${offer.group}`
      ) {
        reply(422, {});
        return;
      }
      const order = {
        id: `order-${randomUUID()}`,
        reference: attributes.external_reference_id,
        offerId,
        status: flags.pending ? "pending" : "completed",
      };
      orders.set(order.id, order);
      sold.add(offerId);
      if (order.status === "completed") complete(order.id);
      if (flags.dropOrderResponse) {
        response.destroy();
        return;
      }
      reply(201, { data: orderData(order) });
      return;
    }
    if (resource === "dids" && request.method === "PATCH" && id && dids.has(id)) {
      if (flags.failRouting) {
        reply(503, {});
        return;
      }
      const did = dids.get(id)!;
      const lifecycle =
        body.data.attributes?.terminated !== undefined ||
        body.data.relationships?.voice_in_trunk.data === null;
      if (lifecycle && flags.failLifecycle) {
        reply(503, {});
        return;
      }
      if (body.data.attributes?.terminated !== undefined) {
        did.terminated = body.data.attributes.terminated;
        did.cycles = body.data.attributes.billing_cycles_count ?? null;
      } else if (body.data.relationships?.voice_in_trunk.data === null) {
        did.trunkId = null;
      } else if (body.data.relationships?.voice_in_trunk.data?.id !== "trunk-test") {
        reply(422, {});
        return;
      } else {
        did.trunkId = "trunk-test";
      }
      if (lifecycle && flags.dropLifecycleResponse) {
        response.destroy();
        return;
      }
      reply(200, { data: didData(did) });
      return;
    }
    reply(404, {});
  });
  return {
    server,
    offers,
    orders,
    dids,
    flags,
    complete,
    get orderPosts() {
      return orderPosts;
    },
  };
}

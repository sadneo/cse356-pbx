import { and, eq, inArray, ne } from "drizzle-orm";
import { ORPCError } from "@orpc/server";
import { billingClient } from "@pbx/runtime/auth";
import type { database } from "@pbx/runtime/database";
import { DidwwRequestError, type didwwClient } from "./didww.ts";
import { numberOrders, numbers } from "./schema.ts";

type Database = Awaited<ReturnType<typeof database>>["db"];
type Order = typeof numberOrders.$inferSelect;

export function numberOrderService(db: Database, didww: ReturnType<typeof didwwClient>) {
  async function load(businessId: string, id: string) {
    const [row] = await db.select().from(numberOrders).where(eq(numberOrders.id, id));
    if (!row || row.businessId !== businessId)
      throw new ORPCError("NOT_FOUND", { message: "Number order not found" });
    return row;
  }

  async function get(businessId: string, id: string) {
    const order = await load(businessId, id);
    const [number] = await db
      .select({
        id: numbers.id,
        number: numbers.e164,
        kind: numbers.kind,
        status: numbers.status,
        createdAt: numbers.createdAt,
      })
      .from(numbers)
      .where(eq(numbers.orderId, id));
    return {
      id: order.id,
      number: order.e164,
      kind: order.kind,
      status: order.status,
      billingInvoiceId: order.billingInvoiceId,
      coverageEnd: order.coverageEnd?.toISOString() ?? null,
      lastError: order.lastError,
      phoneNumber: number ? { ...number, createdAt: number.createdAt.toISOString() } : null,
    };
  }

  async function fail(order: Order, message: string) {
    await db
      .update(numberOrders)
      .set({ status: "provider_failed", lastError: message, closedAt: new Date() })
      .where(
        and(
          eq(numberOrders.id, order.id),
          inArray(numberOrders.status, ["pending_payment", "submitting", "processing", "routing"]),
        ),
      );
  }

  async function fulfill(order: Order) {
    if (!order.didwwOrderId) return;
    const providerOrder = await didww.getOrder(order.didwwOrderId);
    if (
      providerOrder.id !== order.didwwOrderId ||
      providerOrder.attributes.external_reference_id !== order.id
    )
      throw new ORPCError("BAD_GATEWAY", { message: "Provider order does not match purchase" });
    if (providerOrder.attributes.status === "pending") return;
    if (providerOrder.attributes.status === "canceled") {
      await fail(order, "Provider canceled the number order");
      return;
    }
    const owned = (await didww.orderDids(order.didwwOrderId)).find(
      (did) =>
        did.attributes.number === order.e164 &&
        did.relationships.order.data.id === order.didwwOrderId,
    );
    if (!owned) return;
    await db
      .update(numberOrders)
      .set({ status: "routing", didwwDidId: owned.id })
      .where(
        and(eq(numberOrders.id, order.id), inArray(numberOrders.status, ["processing", "routing"])),
      );
    const routed = await didww.routeDid(owned.id, order.trunkId);
    if (
      routed.id !== owned.id ||
      routed.attributes.number !== order.e164 ||
      routed.relationships.order.data.id !== order.didwwOrderId ||
      routed.relationships.voice_in_trunk.data?.id !== order.trunkId ||
      routed.attributes.blocked ||
      routed.attributes.terminated ||
      routed.attributes.awaiting_registration
    )
      throw new ORPCError("BAD_GATEWAY", {
        message: "Provider DID is not ready on the configured trunk",
      });
    await db.transaction(async (tx) => {
      await tx
        .insert(numbers)
        .values({
          businessId: order.businessId,
          e164: order.e164,
          kind: order.kind,
          didwwDidId: owned.id,
          orderId: order.id,
        })
        .onConflictDoNothing({ target: numbers.orderId });
      await tx
        .update(numberOrders)
        .set({ status: "active", lastError: null })
        .where(and(eq(numberOrders.id, order.id), eq(numberOrders.status, "routing")));
    });
  }

  async function purchase(businessId: string, requestId: string, availableDidId: string) {
    let [order] = await db.select().from(numberOrders).where(eq(numberOrders.id, requestId));
    if (!order) {
      const trunkId = process.env.DIDWW_TRUNK_ID;
      if (!trunkId)
        throw new ORPCError("SERVICE_UNAVAILABLE", {
          message: "Number purchases require a configured inbound trunk",
        });
      const offer = await didww.resolveOffer(availableDidId).catch((error: unknown) => {
        if (error instanceof DidwwRequestError && error.httpStatus === 404)
          throw new ORPCError("CONFLICT", { message: "Number is no longer available" });
        throw error;
      });
      await didww.verifyTrunk(trunkId);
      await db.transaction(async (tx) => {
        const [existing] = await tx
          .select({ id: numbers.id })
          .from(numbers)
          .where(and(eq(numbers.e164, offer.number), ne(numbers.status, "released")));
        if (existing) throw new ORPCError("CONFLICT", { message: "Number is already owned" });
        await tx
          .insert(numberOrders)
          .values({
            id: requestId,
            businessId,
            availableDidId,
            e164: offer.number,
            kind: offer.kind,
            skuId: offer.skuId,
            trunkId,
          })
          .onConflictDoNothing({ target: numberOrders.id });
      });
      order = await load(businessId, requestId);
    }
    if (order.businessId !== businessId)
      throw new ORPCError("NOT_FOUND", { message: "Number order not found" });
    if (order.availableDidId !== availableDidId)
      throw new ORPCError("CONFLICT", { message: "Purchase request ID has different input" });
    if (order.status === "pending_payment") {
      const billed = await billingClient().purchaseSubscription({
        businessId,
        requestId,
        product: order.kind === "local" ? "local_number" : "toll_free_number",
        quantity: 1,
        resourceRef: order.e164,
      });
      const coverageEnd = new Date(billed.subscription.periodEnd);
      const accepted =
        billed.subscription.status === "active" ||
        billed.subscription.status === "cancel_scheduled";
      const [claimed] = await db
        .update(numberOrders)
        .set({
          status: accepted ? "submitting" : "pending_payment",
          billingInvoiceId: billed.billing.invoice.id,
          coverageEnd,
        })
        .where(and(eq(numberOrders.id, requestId), eq(numberOrders.status, "pending_payment")))
        .returning();
      if (!claimed || !accepted) return get(businessId, requestId);
      order = claimed;
      if (coverageEnd.getTime() <= Date.now()) {
        await fail(order, "Coverage expired before the provider order");
        return get(businessId, requestId);
      }
      let placed: Awaited<ReturnType<typeof didww.placeOrder>>;
      try {
        placed = await didww.placeOrder({ requestId, availableDidId, skuId: order.skuId });
      } catch (error) {
        if (
          error instanceof DidwwRequestError &&
          error.httpStatus >= 400 &&
          error.httpStatus < 500 &&
          ![408, 409, 429].includes(error.httpStatus)
        )
          await fail(order, "Provider rejected the number order");
        else if (error instanceof ORPCError)
          await db
            .update(numberOrders)
            .set({ lastError: "Provider order outcome is unknown; reconciliation is required" })
            .where(and(eq(numberOrders.id, requestId), eq(numberOrders.status, "submitting")));
        else throw error;
        return get(businessId, requestId);
      }
      if (placed.attributes.external_reference_id !== requestId)
        throw new ORPCError("BAD_GATEWAY", { message: "Unexpected provider order reference" });
      await db
        .update(numberOrders)
        .set({ status: "processing", didwwOrderId: placed.id })
        .where(and(eq(numberOrders.id, requestId), eq(numberOrders.status, "submitting")));
      order = await load(businessId, requestId);
    }
    if (order.status === "processing" || order.status === "routing") await fulfill(order);
    return get(businessId, requestId);
  }

  return { purchase, get };
}

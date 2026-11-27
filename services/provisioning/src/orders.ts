import { randomUUID } from "node:crypto";
import { and, asc, eq, gt, inArray, isNull, lte, ne, or } from "drizzle-orm";
import { ORPCError } from "@orpc/server";
import { billingClient } from "@pbx/runtime/auth";
import { DidwwRequestError, type didwwClient } from "./didww.ts";
import { isDue, numberEvent, numberOrders, numbers, outbox, type Database } from "./schema.ts";
import { logger } from "@pbx/runtime/log";

type Order = typeof numberOrders.$inferSelect;

function purchaseInput(order: Pick<Order, "id" | "businessId" | "kind" | "e164">) {
  return {
    businessId: order.businessId,
    requestId: order.id,
    product: order.kind === "local" ? ("local_number" as const) : ("toll_free_number" as const),
    quantity: 1,
    resourceRef: order.e164,
  };
}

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
          inArray(numberOrders.status, ["pending", "submitting", "processing", "routing"]),
        ),
      );
  }

  async function fulfill(candidate: Order, owner: string) {
    // Provider and Billing calls run outside any transaction so they hold no connection. The lease
    // keeps other workers out, and every write below requires it, so a worker whose lease expired
    // mid-call cannot undo a new owner's progress. The provider and Billing calls are idempotent
    // for a retried order.
    const held = and(eq(numberOrders.id, candidate.id), eq(numberOrders.leaseOwner, owner));
    const [order] = await db
      .select()
      .from(numberOrders)
      .where(
        and(
          held,
          gt(numberOrders.leaseUntil, new Date()),
          inArray(numberOrders.status, ["processing", "routing"]),
        ),
      );
    if (!order?.didwwOrderId) return;
    const providerOrder = await didww.getOrder(order.didwwOrderId);
    if (
      providerOrder.id !== order.didwwOrderId ||
      providerOrder.attributes.external_reference_id !== order.id
    )
      throw new ORPCError("BAD_GATEWAY", { message: "Provider order does not match purchase" });
    if (providerOrder.attributes.status === "pending") return;
    if (providerOrder.attributes.status === "canceled") {
      if ((await didww.orderDids(order.didwwOrderId)).length) {
        await db
          .update(numberOrders)
          .set({ status: "needs_review", lastError: "Canceled provider order still owns DIDs" })
          .where(held);
        return;
      }
      await db
        .update(numberOrders)
        .set({
          status: "provider_failed",
          lastError: "Provider canceled the number order",
          closedAt: new Date(),
        })
        .where(held);
      return;
    }
    const owned = (await didww.orderDids(order.didwwOrderId)).find(
      (did) =>
        did.attributes.number === order.e164 &&
        did.relationships.order.data.id === order.didwwOrderId,
    );
    if (!owned) return;
    // Confirm and extend the lease before routing, so a superseded worker stops here. The DID is
    // recorded only with the order's outcome: a routing or Billing error leaves the order as it was
    // (normally `processing`) for the next attempt.
    const [leased] = await db
      .update(numberOrders)
      .set({ leaseUntil: new Date(Date.now() + 300_000) })
      .where(and(held, inArray(numberOrders.status, ["processing", "routing"])))
      .returning({ id: numberOrders.id });
    if (!leased) return;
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
    // Billing charges only for a routed number; a declined card leaves an open invoice.
    let billed: Awaited<ReturnType<ReturnType<typeof billingClient>["purchaseSubscription"]>>;
    try {
      billed = await billingClient().purchaseSubscription(purchaseInput(order));
    } catch (error) {
      if (!(error instanceof ORPCError && [402, 404, 409].includes(error.status))) throw error;
      // checkPurchase passed before the order was placed, so the account changed since. Nobody
      // pays for the number, so stop its provider renewal and close the order; the number can
      // then be ordered again. A failure here throws, and the next attempt repeats both calls.
      const stopped = await didww.setRenewal(owned.id, false);
      if (
        stopped.id !== owned.id ||
        !stopped.attributes.terminated ||
        stopped.attributes.billing_cycles_count !== 0
      )
        throw new ORPCError("BAD_GATEWAY", { message: "Provider did not cancel number renewal" });
      await db
        .update(numberOrders)
        .set({
          status: "provider_failed",
          didwwDidId: owned.id,
          lastError: `Billing rejected the routed number: ${error.message}`,
          closedAt: new Date(),
        })
        .where(held);
      return;
    }
    const activated = await billingClient().activateNumberSubscription({
      businessId: order.businessId,
      subscriptionId: order.id,
      number: order.e164,
    });
    const coverageEnd = new Date(activated.periodEnd);
    await db.transaction(async (tx) => {
      const [active] = await tx
        .update(numberOrders)
        .set({
          status: "active",
          didwwDidId: owned.id,
          lastError: null,
          coverageEnd,
          billingInvoiceId: billed.billing.invoice.id,
        })
        .where(and(held, inArray(numberOrders.status, ["processing", "routing"])))
        .returning({ id: numberOrders.id });
      if (!active) return;
      const [created] = await tx
        .insert(numbers)
        .values({
          businessId: order.businessId,
          e164: order.e164,
          kind: order.kind,
          didwwDidId: owned.id,
          orderId: order.id,
          coverageEnd,
        })
        .onConflictDoNothing({ target: numbers.orderId })
        .returning();
      if (created) await tx.insert(outbox).values(numberEvent(created));
    });
  }

  async function purchase(
    businessId: string,
    requestId: string,
    availableDidId: string,
    recovery = false,
  ) {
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
      // The provider charges us when the order is placed, so reject ineligible purchases first.
      await billingClient().checkPurchase(
        purchaseInput({ id: requestId, businessId, kind: offer.kind, e164: offer.number }),
      );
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
            nextAttemptAt: new Date(Date.now() + 30_000),
          })
          .onConflictDoNothing({ target: numberOrders.id });
      });
      order = await load(businessId, requestId);
    }
    if (order.businessId !== businessId)
      throw new ORPCError("NOT_FOUND", { message: "Number order not found" });
    if (order.availableDidId !== availableDidId)
      throw new ORPCError("CONFLICT", { message: "Purchase request ID has different input" });
    const owner = randomUUID();
    const [leased] = await db
      .update(numberOrders)
      .set({ leaseOwner: owner, leaseUntil: new Date(Date.now() + 300_000) })
      .where(
        and(
          eq(numberOrders.id, requestId),
          or(isNull(numberOrders.leaseUntil), lte(numberOrders.leaseUntil, new Date())),
        ),
      )
      .returning();
    if (!leased) return get(businessId, requestId);
    order = leased;
    const heartbeat = setInterval(() => {
      void db
        .update(numberOrders)
        .set({ leaseUntil: new Date(Date.now() + 300_000) })
        .where(and(eq(numberOrders.id, requestId), eq(numberOrders.leaseOwner, owner)))
        .catch((error: unknown) =>
          logger.error({ err: error }, "Number order lease renewal failed"),
        );
    }, 30_000);
    heartbeat.unref();
    try {
      if (recovery && order.status === "submitting") {
        const matches = await didww.findOrders(order.id);
        if (matches.length === 1) {
          await db
            .update(numberOrders)
            .set({ status: "processing", didwwOrderId: matches[0]!.id, lastError: null })
            .where(eq(numberOrders.id, requestId));
          order = await load(businessId, requestId);
        } else if (matches.length > 1 || Date.now() - order.createdAt.getTime() > 1_800_000) {
          await db
            .update(numberOrders)
            .set({
              status: "needs_review",
              lastError: "Provider submission could not be uniquely reconciled",
            })
            .where(eq(numberOrders.id, requestId));
          return get(businessId, requestId);
        }
      }
      if (order.status === "pending") {
        const [claimed] = await db
          .update(numberOrders)
          .set({ status: "submitting" })
          .where(and(eq(numberOrders.id, requestId), eq(numberOrders.status, "pending")))
          .returning();
        if (!claimed) return get(businessId, requestId);
        order = claimed;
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
      if (order.status === "processing" || order.status === "routing") await fulfill(order, owner);
      return get(businessId, requestId);
    } finally {
      clearInterval(heartbeat);
      await db
        .update(numberOrders)
        .set({ leaseOwner: null, leaseUntil: null, nextAttemptAt: new Date(Date.now() + 5_000) })
        .where(and(eq(numberOrders.id, requestId), eq(numberOrders.leaseOwner, owner)));
    }
  }

  let running = false;
  async function recover() {
    if (running) return;
    running = true;
    try {
      const due = await db
        .select()
        .from(numberOrders)
        .where(
          and(
            inArray(numberOrders.status, ["pending", "submitting", "processing", "routing"]),
            isDue(numberOrders.nextAttemptAt),
            or(isNull(numberOrders.leaseUntil), lte(numberOrders.leaseUntil, new Date())),
          ),
        )
        .orderBy(asc(numberOrders.nextAttemptAt))
        .limit(20);
      for (const row of due) {
        try {
          await purchase(row.businessId, row.id, row.availableDidId, true);
        } catch (error) {
          logger.error({ err: error, orderId: row.id }, "Number order recovery failed");
        }
      }
    } finally {
      running = false;
    }
  }
  return { purchase, get, recover };
}

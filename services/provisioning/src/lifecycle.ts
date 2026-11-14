import { randomUUID } from "node:crypto";
import { and, asc, eq, gt, isNull, lte, ne, or, sql } from "drizzle-orm";
import { ORPCError } from "@orpc/server";
import { billingClient } from "@pbx/runtime/auth";
import { DidwwRequestError, type didwwClient } from "./didww.ts";
import { isDue, numberEvent, numberOrders, numbers, outbox, type Database } from "./schema.ts";

type NumberRow = typeof numbers.$inferSelect;

function view(row: NumberRow) {
  return {
    id: row.id,
    number: row.e164,
    kind: row.kind,
    status: row.status,
    createdAt: row.createdAt.toISOString(),
  };
}

export function numberLifecycleService(db: Database, didww: ReturnType<typeof didwwClient>) {
  async function load(businessId: string, id: string) {
    const [row] = await db
      .select()
      .from(numbers)
      .where(and(eq(numbers.id, id), eq(numbers.businessId, businessId)));
    if (!row) throw new ORPCError("NOT_FOUND", { message: "Phone number not found" });
    if (!row.orderId)
      throw new ORPCError("CONFLICT", { message: "Phone number has no linked billing purchase" });
    return row;
  }

  async function release(businessId: string, id: string) {
    const row = await load(businessId, id);
    if (row.releaseAt) return { number: view(row), releaseAt: row.releaseAt.toISOString() };
    const subscription = await billingClient().updateSubscriptionRenewal({
      businessId,
      subscriptionId: row.orderId!,
      renew: false,
    });
    const releaseAt = new Date(subscription.periodEnd);
    const saved = await db.transaction(async (tx) => {
      const [row] = await tx
        .update(numbers)
        .set({
          status: "release_scheduled",
          releaseAt,
          coverageEnd: releaseAt,
          nextAttemptAt: new Date(),
          leaseOwner: null,
          leaseUntil: null,
          revision: sql`${numbers.revision} + 1`,
        })
        .where(and(eq(numbers.id, id), eq(numbers.status, "active")))
        .returning();
      if (row) await tx.insert(outbox).values(numberEvent(row));
      return row;
    });
    return {
      number: view(saved ?? (await load(businessId, id))),
      releaseAt: releaseAt.toISOString(),
    };
  }

  /** Returns when this number next needs provider work, or nothing once it is released. */
  async function reconcile(
    row: NumberRow & { didwwOrderId: string | null },
    owner: string,
  ): Promise<Date | undefined> {
    if (!row.orderId)
      throw new ORPCError("CONFLICT", { message: "Phone number has no billing purchase" });
    const subscription =
      row.status === "active"
        ? await billingClient().activateNumberSubscription({
            businessId: row.businessId,
            subscriptionId: row.orderId,
            number: row.e164,
          })
        : await billingClient().numberSubscription({
            businessId: row.businessId,
            subscriptionId: row.orderId,
          });
    if (
      subscription.resourceRef !== row.e164 ||
      subscription.product !== (row.kind === "local" ? "local_number" : "toll_free_number")
    )
      throw new ORPCError("CONFLICT", { message: "Number billing resource does not match" });
    const coverageEnd = new Date(subscription.periodEnd);
    return db.transaction(async (tx) => {
      // Keep the row locked through provider I/O so an expired worker cannot undo a new owner.
      const [current] = await tx
        .select()
        .from(numbers)
        .where(
          and(
            eq(numbers.id, row.id),
            eq(numbers.leaseOwner, owner),
            gt(numbers.leaseUntil, new Date()),
            ne(numbers.status, "released"),
          ),
        )
        .for("update");
      if (!current) return undefined;
      // Billing owns cancellation, including changes made by stopping the account's plan.
      const releaseAt = current.releaseAt ?? (subscription.renew ? null : coverageEnd);
      const status = releaseAt ? "release_scheduled" : "active";
      const changed =
        status !== current.status || releaseAt?.getTime() !== current.releaseAt?.getTime();
      const [updated] = await tx
        .update(numbers)
        .set({
          coverageEnd,
          releaseAt,
          status,
          ...(changed ? { revision: sql`${numbers.revision} + 1` } : {}),
        })
        .where(eq(numbers.id, row.id))
        .returning();
      if (changed && updated) await tx.insert(outbox).values(numberEvent(updated));
      const due = releaseAt !== null && releaseAt.getTime() <= Date.now();
      const finish = async () => {
        const [released] = await tx
          .update(numbers)
          .set({ status: "released", lastError: null, revision: sql`${numbers.revision} + 1` })
          .where(eq(numbers.id, row.id))
          .returning();
        if (released) await tx.insert(outbox).values(numberEvent(released));
        await tx
          .update(numberOrders)
          .set({ closedAt: new Date() })
          .where(eq(numberOrders.id, row.orderId!));
      };
      let provider: Awaited<ReturnType<typeof didww.getDid>>;
      try {
        provider = await didww.getDid(row.didwwDidId);
      } catch (error) {
        if (due && error instanceof DidwwRequestError && error.httpStatus === 404) {
          await finish();
          return undefined;
        }
        throw error;
      }
      const verify = (did: typeof provider) => {
        if (
          did.id !== row.didwwDidId ||
          did.attributes.number !== row.e164 ||
          did.relationships.order.data.id !== row.didwwOrderId
        )
          throw new ORPCError("BAD_GATEWAY", {
            message: "Provider DID does not match owned number",
          });
      };
      verify(provider);
      if (!due) {
        if (provider.attributes.blocked || provider.attributes.awaiting_registration)
          throw new ORPCError("BAD_GATEWAY", { message: "Owned DID requires provider attention" });
        if (provider.attributes.terminated || provider.attributes.billing_cycles_count !== null) {
          provider = await didww.setRenewal(row.didwwDidId, true);
          verify(provider);
          if (provider.attributes.terminated || provider.attributes.billing_cycles_count !== null)
            throw new ORPCError("BAD_GATEWAY", {
              message: "Provider did not enable number renewal",
            });
        }
        return releaseAt ?? coverageEnd;
      }
      if (provider.relationships.voice_in_trunk.data !== null) {
        provider = await didww.disconnectDid(row.didwwDidId);
        verify(provider);
        if (provider.relationships.voice_in_trunk.data !== null)
          throw new ORPCError("BAD_GATEWAY", {
            message: "Provider did not disconnect released number",
          });
      }
      if (!provider.attributes.terminated || provider.attributes.billing_cycles_count !== 0) {
        provider = await didww.setRenewal(row.didwwDidId, false);
        verify(provider);
        if (!provider.attributes.terminated || provider.attributes.billing_cycles_count !== 0)
          throw new ORPCError("BAD_GATEWAY", { message: "Provider did not cancel number renewal" });
      }
      const expiresAt = new Date(Date.parse(provider.attributes.expires_at));
      if (expiresAt.getTime() > Date.now()) return expiresAt;
      await finish();
      return undefined;
    });
  }

  let running = false;
  async function recover() {
    if (running) return;
    running = true;
    try {
      const due = await db
        .select()
        .from(numbers)
        .where(
          and(
            ne(numbers.status, "released"),
            isDue(numbers.nextAttemptAt),
            or(isNull(numbers.leaseUntil), lte(numbers.leaseUntil, new Date())),
          ),
        )
        .orderBy(asc(numbers.nextAttemptAt))
        .limit(20);
      for (const row of due) {
        const owner = randomUUID();
        let next = new Date(Date.now() + 5_000);
        const [claimed] = await db
          .update(numbers)
          .set({ leaseOwner: owner, leaseUntil: new Date(Date.now() + 300_000) })
          .where(
            and(
              eq(numbers.id, row.id),
              ne(numbers.status, "released"),
              isDue(numbers.nextAttemptAt),
              or(isNull(numbers.leaseUntil), lte(numbers.leaseUntil, new Date())),
            ),
          )
          .returning();
        if (!claimed) continue;
        try {
          const [order] = claimed.orderId
            ? await db.select().from(numberOrders).where(eq(numberOrders.id, claimed.orderId))
            : [];
          const wake = await reconcile(
            { ...claimed, didwwOrderId: order?.didwwOrderId ?? null },
            owner,
          );
          // Billing does not notify plan cancellations, so recheck at least hourly.
          if (wake && wake.getTime() > next.getTime())
            next = new Date(Math.min(wake.getTime(), Date.now() + 3_600_000));
          await db
            .update(numbers)
            .set({ lastError: null })
            .where(and(eq(numbers.id, row.id), eq(numbers.leaseOwner, owner)));
        } catch (error) {
          await db
            .update(numbers)
            .set({ lastError: "Number lifecycle reconciliation failed; retry scheduled" })
            .where(and(eq(numbers.id, row.id), eq(numbers.leaseOwner, owner)));
          console.error(
            "Number lifecycle reconciliation failed",
            row.id,
            error instanceof ORPCError
              ? error.message
              : error instanceof Error
                ? error.name
                : "Unknown error",
          );
        } finally {
          await db
            .update(numbers)
            .set({
              leaseOwner: null,
              leaseUntil: null,
              nextAttemptAt: next,
            })
            .where(and(eq(numbers.id, row.id), eq(numbers.leaseOwner, owner)));
        }
      }
    } finally {
      running = false;
    }
  }
  return { release, recover };
}

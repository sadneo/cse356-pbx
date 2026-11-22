import { randomUUID } from "node:crypto";
import { and, asc, eq, inArray, isNull, lt, lte, sql } from "drizzle-orm";
import { Decimal } from "./decimal.ts";
import { periodDates } from "./period.ts";
import { cancelSubscriptions } from "./subscriptions.ts";
import { renewingSubscriptions } from "./subscriptions.ts";
import type { invoiceService } from "./invoices.ts";
import { subscriptionDescriptions } from "./catalog.ts";
import {
  accounts,
  billingCycles,
  invoiceLines,
  invoices,
  paymentAttempts,
  subscriptionItems,
  subscriptionPeriods,
  currentSubscriptions,
  usageCharges,
  usageLegs,
  isDue,
  type Database,
} from "./schema.ts";
import { logger } from "@pbx/runtime/log";

const hour = 3_600_000;
const retryHours = [1, 3, 12, 24, 72, 168];
const retryWindow = 14 * 24 * hour;

export function nextRetry(invoiceCreatedAt: Date, now: number): Date | null {
  const giveUp = invoiceCreatedAt.getTime() + retryWindow;
  if (now >= giveUp) return null;
  let at = invoiceCreatedAt.getTime();
  for (let i = 0; at <= now; i++) at += retryHours[Math.min(i, retryHours.length - 1)]! * hour;
  return new Date(Math.min(at, giveUp));
}

export function cycleService(
  db: Database,
  billing: ReturnType<typeof invoiceService>,
  hasDeparted: (businessId: string) => Promise<boolean>,
) {
  async function close(businessId: string) {
    await db.transaction(async (tx) => {
      const [account] = await tx
        .select()
        .from(accounts)
        .where(eq(accounts.businessId, businessId))
        .for("update");
      if (
        !account?.signedUpAt ||
        !account.nextBillingAt ||
        account.nextBillingAt.getTime() > Date.now()
      )
        return;
      const boundary = account.nextBillingAt;
      const [pending] = await tx
        .select({ count: sql<number>`count(*)::int` })
        .from(usageLegs)
        .where(
          and(
            eq(usageLegs.businessId, businessId),
            lt(usageLegs.endedAt, boundary),
            eq(usageLegs.ratingStatus, "pending"),
          ),
        );
      // Allow accounting to settle while keeping invoice creation within the one-hour deadline.
      if (pending?.count && Date.now() - boundary.getTime() < 55 * 60_000) return;
      // Check PBX before renewing, including departures from before the event consumer existed.
      if (await hasDeparted(businessId)) await cancelSubscriptions(tx, businessId);
      const end = periodDates(account.signedUpAt, account.timezone, boundary).periodEnd;
      const items = await currentSubscriptions(tx).where(
        and(
          eq(subscriptionItems.businessId, businessId),
          isNull(subscriptionItems.retiredAt),
          lte(subscriptionItems.periodEnd, boundary),
        ),
      );
      const renewing = renewingSubscriptions(items);
      // Usage lines are built and inserted in SQL so a busy account's period stays in Postgres.
      // Rating takes the same account lock, so the charges cannot change until commit.
      const unbilled = and(
        eq(usageCharges.businessId, businessId),
        isNull(usageCharges.invoiceId),
        lt(usageLegs.endedAt, boundary),
      );
      const [usage] = await tx
        .select({
          count: sql<number>`count(*)::int`,
          cents: sql<string>`coalesce(sum(${usageCharges.chargeCents}), 0)::text`,
        })
        .from(usageCharges)
        .innerJoin(usageLegs, eq(usageLegs.id, usageCharges.id))
        .where(unbilled);
      const invoiceId = randomUUID();
      const lines = renewing.map((item) => ({
        description: `${subscriptionDescriptions[item.product]} (${item.quantity}) through ${end.toISOString()}`,
        amountCents: new Decimal(item.unitPrice)
          .times(String(item.quantity))
          .times("100")
          .toString(),
        sourceRef: item.id,
      }));
      const usageLines = {
        count: usage?.count ?? 0,
        exactAmountCents: usage?.cents ?? "0",
        insert: (invoice: string, first: number) =>
          tx.execute(sql`
            INSERT INTO ${invoiceLines}
              (invoice_id, position, source_ref, description, quantity, unit_price, amount_cents)
            SELECT
              ${invoice}::uuid,
              ${first}::int - 1 + row_number() OVER (ORDER BY ${usageLegs.endedAt}, ${usageCharges.id}),
              ${usageCharges.id}::text,
              format(
                'Call %s, leg %s, %s, ended %s: %ss, %ss included',
                ${usageLegs.sessionId},
                ${usageLegs.sourceLegId},
                ${usageLegs.callee},
                to_char(${usageLegs.endedAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                ${usageCharges.billableSeconds},
                ${usageCharges.includedSeconds}
              ),
              1,
              trim_scale(${usageCharges.chargeCents} / 100),
              ${usageCharges.chargeCents}
            FROM ${usageCharges}
            INNER JOIN ${usageLegs} ON ${usageLegs.id} = ${usageCharges.id}
            WHERE ${unbilled}`),
      };
      await billing.finalize(
        tx,
        {
          kind: "renewal",
          periodStart: boundary.toISOString(),
          periodEnd: end.toISOString(),
          businessId,
          requestId: invoiceId,
          items:
            lines.length || usageLines.count
              ? lines
              : [
                  {
                    description: `No charges through ${boundary.toISOString()}`,
                    amountCents: "0",
                    sourceRef: null,
                  },
                ],
        },
        usageLines,
      );
      await tx
        .insert(billingCycles)
        .values({ id: invoiceId, businessId, periodStart: boundary, periodEnd: end, invoiceId });
      for (const row of items) {
        const item = row.subscription_items;
        if (renewing.some((renewal) => renewal.id === item.id)) {
          await tx
            .insert(subscriptionPeriods)
            .values({ subscriptionId: item.id, periodStart: boundary, periodEnd: end, invoiceId });
          await tx
            .update(subscriptionItems)
            .set({ periodStart: boundary, periodEnd: end })
            .where(eq(subscriptionItems.id, item.id));
        } else
          await tx
            .update(subscriptionItems)
            .set({ retiredAt: boundary, renew: false })
            .where(eq(subscriptionItems.id, item.id));
      }
      await tx
        .update(usageCharges)
        .set({ invoiceId })
        .where(
          and(
            eq(usageCharges.businessId, businessId),
            isNull(usageCharges.invoiceId),
            inArray(
              usageCharges.id,
              tx
                .select({ id: usageLegs.id })
                .from(usageLegs)
                .where(and(eq(usageLegs.businessId, businessId), lt(usageLegs.endedAt, boundary))),
            ),
          ),
        );
      await tx
        .update(accounts)
        .set({ nextBillingAt: end })
        .where(eq(accounts.businessId, businessId));
    });
  }

  async function collectDue() {
    const payable = await db
      .select({
        id: billingCycles.id,
        businessId: billingCycles.businessId,
        invoiceId: billingCycles.invoiceId,
        createdAt: invoices.createdAt,
      })
      .from(billingCycles)
      .innerJoin(invoices, eq(invoices.id, billingCycles.invoiceId))
      .where(
        and(
          eq(invoices.status, "open"),
          eq(invoices.collectionBlocked, false),
          isDue(billingCycles.nextAttemptAt),
        ),
      )
      .orderBy(asc(billingCycles.nextAttemptAt))
      .limit(100);
    for (const row of payable) {
      const [claim] = await db
        .update(billingCycles)
        .set({ nextAttemptAt: new Date(Date.now() + 30_000) })
        .where(and(eq(billingCycles.id, row.id), isDue(billingCycles.nextAttemptAt)))
        .returning();
      if (!claim) continue;
      try {
        await billing.collect(row.businessId, row.invoiceId);
      } catch (error) {
        logger.error({ err: error, invoiceId: row.invoiceId }, "Scheduled collection failed");
      }
      const [latest] = await db
        .select({
          method: paymentAttempts.paymentMethodId,
          status: paymentAttempts.status,
          startedAt: paymentAttempts.createdAt,
          authenticationRequestedAt: paymentAttempts.authenticationRequestedAt,
          current: accounts.paymentMethodId,
        })
        .from(paymentAttempts)
        .innerJoin(accounts, eq(accounts.businessId, row.businessId))
        .where(eq(paymentAttempts.invoiceId, row.invoiceId))
        .orderBy(sql`${paymentAttempts.sequence} desc`)
        .limit(1);
      if (
        latest?.status === "pending" ||
        (latest?.status === "requires_action" &&
          Date.now() - (latest.authenticationRequestedAt ?? latest.startedAt).getTime() < hour) ||
        (latest?.status === "failed" && latest.method !== latest.current)
      )
        await db
          .update(billingCycles)
          .set({ nextAttemptAt: new Date(Date.now() + 5_000) })
          .where(eq(billingCycles.id, row.id));
      else if (latest?.status !== "succeeded")
        await db
          .update(billingCycles)
          .set({ nextAttemptAt: nextRetry(row.createdAt, Date.now()) })
          .where(eq(billingCycles.id, row.id));
    }
  }

  return {
    async recover() {
      const due = await db
        .select({ businessId: accounts.businessId })
        .from(accounts)
        .where(lte(accounts.nextBillingAt, new Date()))
        .orderBy(asc(accounts.nextBillingAt))
        .limit(100);
      for (const row of due) {
        try {
          await close(row.businessId);
        } catch (error) {
          logger.error({ err: error, businessId: row.businessId }, "Billing period close failed");
        }
      }
      await collectDue();
      await billing.recoverPurchases();
    },
  };
}

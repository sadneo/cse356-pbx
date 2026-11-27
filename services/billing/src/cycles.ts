import { randomUUID } from "node:crypto";
import { and, asc, eq, isNull, lt, lte, sql } from "drizzle-orm";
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

/** Rated legs of a closed period that no invoice lists yet. */
const unbilled = (businessId: string, boundary: Date) =>
  and(
    eq(usageLegs.businessId, businessId),
    eq(usageLegs.ratingStatus, "rated"),
    isNull(usageLegs.invoiceId),
    lt(usageLegs.endedAt, boundary),
  );

// Legs per itemization transaction: under a second each locally, and seconds on production's
// slower shared disks.
const itemizeChunk = 5_000;

export function cycleService(
  db: Database,
  billing: ReturnType<typeof invoiceService>,
  hasDeparted: (businessId: string) => Promise<boolean>,
  { chunk = itemizeChunk } = {},
) {
  /**
   * Closes the account's due period. Without `departed`, stops once the period is ready to close
   * and returns "ask PBX": the caller asks outside any transaction, so the lookup holds no
   * connection or account lock, and calls again with the answer.
   */
  async function close(businessId: string, departed?: boolean): Promise<"ask PBX" | undefined> {
    return await db.transaction(async (tx) => {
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
      if (departed === undefined) return "ask PBX";
      if (departed) await cancelSubscriptions(tx, businessId);
      const end = periodDates(account.signedUpAt, account.timezone, boundary).periodEnd;
      const items = await currentSubscriptions(tx).where(
        and(
          eq(subscriptionItems.businessId, businessId),
          isNull(subscriptionItems.retiredAt),
          lte(subscriptionItems.periodEnd, boundary),
        ),
      );
      const renewing = renewingSubscriptions(items);
      // Rating takes the same account lock, so the unbilled legs cannot change until commit; after
      // it, rating holds back legs that end before the boundary until itemization finishes.
      const [usage] = await tx
        .select({
          count: sql<number>`count(*)::int`,
          chargedCents: sql<string>`trim_scale(coalesce(sum(${usageLegs.chargeCents}) FILTER (WHERE NOT ${usageLegs.prepaid}), 0))::text`,
          deductedCents: sql<string>`trim_scale(coalesce(sum(${usageLegs.chargeCents}) FILTER (WHERE ${usageLegs.prepaid}), 0))::text`,
        })
        .from(usageLegs)
        .where(unbilled(businessId, boundary));
      const invoiceId = randomUUID();
      const lines = renewing.map((item) => ({
        description: `${subscriptionDescriptions[item.product]} (${item.quantity}) through ${end.toISOString()}`,
        amountCents: new Decimal(item.unitPrice)
          .times(String(item.quantity))
          .times("100")
          .toString(),
        sourceRef: item.id,
      }));
      await billing.finalize(
        tx,
        {
          kind: "renewal",
          periodStart: boundary.toISOString(),
          periodEnd: end.toISOString(),
          businessId,
          requestId: invoiceId,
          items:
            lines.length || usage?.count
              ? lines
              : [
                  {
                    description: `No charges through ${boundary.toISOString()}`,
                    amountCents: "0",
                    sourceRef: null,
                  },
                ],
        },
        // Calls are itemized afterwards in chunks (see `itemize`), outside this transaction.
        usage?.count ? { exactAmountCents: usage.chargedCents } : undefined,
      );
      if (new Decimal(usage?.deductedCents ?? "0").gt("0"))
        await tx
          .update(invoices)
          .set({ usageDeductedCents: usage!.deductedCents })
          .where(eq(invoices.id, invoiceId));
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
        .update(accounts)
        .set({ nextBillingAt: end })
        .where(eq(accounts.businessId, businessId));
      return undefined;
    });
  }

  /**
   * Lists the calls of each closed period on its renewal invoice, `chunk` legs per transaction,
   * then shows the invoice. A chunk locks only its legs, so a busy account's renewal never holds
   * the account row for longer than the close itself. A restart resumes after the last chunk.
   */
  async function itemize() {
    const pending = await db
      .select({
        id: invoices.id,
        businessId: invoices.businessId,
        boundary: invoices.periodStart,
      })
      .from(invoices)
      .where(eq(invoices.itemizing, true));
    for (const invoice of pending) {
      try {
        let written: number;
        do {
          written = await db.transaction(async (tx) => {
            // Prepaid credit already paid for these legs; their lines list them without charging.
            const [{ count }] = (await tx.execute(sql`
              WITH picked AS (
                SELECT ${usageLegs.id} FROM ${usageLegs}
                WHERE ${unbilled(invoice.businessId, invoice.boundary)}
                ORDER BY ${usageLegs.endedAt}, ${usageLegs.id}
                LIMIT ${chunk}
                FOR UPDATE
              ), marked AS (
                UPDATE ${usageLegs} SET invoice_id = ${invoice.id}
                FROM picked WHERE ${usageLegs.id} = picked.id
                RETURNING ${usageLegs}.*
              ), first AS (
                SELECT coalesce(max(${invoiceLines.position}) + 1, 0) AS position
                FROM ${invoiceLines} WHERE ${invoiceLines.invoiceId} = ${invoice.id}
              ), lines AS (
                INSERT INTO ${invoiceLines}
                  (invoice_id, position, source_ref, description, quantity, unit_price, amount_cents)
                SELECT
                  ${invoice.id}::uuid,
                  first.position - 1 + row_number() OVER (ORDER BY marked.ended_at, marked.id),
                  marked.id::text,
                  format(
                    'Call %s, leg %s, %s, ended %s: %ss, %ss included%s',
                    marked.session_id,
                    marked.source_leg_id,
                    marked.callee,
                    to_char(marked.ended_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                    marked.billable_seconds,
                    marked.included_seconds,
                    CASE WHEN marked.prepaid
                      THEN format(', $%s deducted from prepaid credit', trim_scale(marked.charge_cents * 0.01))
                      ELSE '' END
                  ),
                  1,
                  -- Multiplying keeps every digit; numeric division may round.
                  trim_scale(CASE WHEN marked.prepaid THEN 0 ELSE marked.charge_cents END * 0.01),
                  CASE WHEN marked.prepaid THEN 0 ELSE marked.charge_cents END
                FROM marked, first
                RETURNING 1
              )
              SELECT count(*)::int AS count FROM lines
            `)) as unknown as [{ count: number }];
            if (count < chunk)
              await tx
                .update(invoices)
                .set({ itemizing: false })
                .where(eq(invoices.id, invoice.id));
            return count;
          });
        } while (written === chunk);
      } catch (error) {
        logger.error({ err: error, invoiceId: invoice.id }, "Renewal itemization failed");
      }
    }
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
          eq(invoices.itemizing, false),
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
        await billing.charge(row.businessId, row.invoiceId);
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
    itemize,
    async recover() {
      const due = await db
        .select({ businessId: accounts.businessId })
        .from(accounts)
        .where(lte(accounts.nextBillingAt, new Date()))
        .orderBy(asc(accounts.nextBillingAt))
        .limit(100);
      for (const row of due) {
        try {
          if (await close(row.businessId))
            await close(row.businessId, await hasDeparted(row.businessId));
        } catch (error) {
          logger.error({ err: error, businessId: row.businessId }, "Billing period close failed");
        }
      }
      await itemize();
      await collectDue();
      await billing.recoverPurchases();
    },
  };
}

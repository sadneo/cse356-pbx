import { randomUUID } from "node:crypto";
import { and, asc, eq, inArray, isNull, lt, lte, sql } from "drizzle-orm";
import { Temporal } from "temporal-polyfill";
import type { database } from "@pbx/runtime/database";
import { Decimal } from "./decimal.ts";
import { periodContaining } from "./period.ts";
import type { invoiceService } from "./invoices.ts";
import { subscriptionCatalog } from "./catalog.ts";
import {
  accounts,
  billingCycles,
  invoices,
  paymentAttempts,
  subscriptionItems,
  subscriptionPeriods,
  usageCharges,
  usageLegs,
} from "./schema.ts";

type Database = Awaited<ReturnType<typeof database>>["db"];

export function cycleService(db: Database, billing: ReturnType<typeof invoiceService>) {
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
      const period = periodContaining(
        Temporal.Instant.from(account.signedUpAt.toISOString()),
        account.timezone,
        Temporal.Instant.from(boundary.toISOString()),
      );
      const end = new Date(period.end.toString());
      const items = await tx
        .select()
        .from(subscriptionItems)
        .innerJoin(invoices, eq(invoices.id, subscriptionItems.initialInvoiceId))
        .where(
          and(
            eq(subscriptionItems.businessId, businessId),
            isNull(subscriptionItems.retiredAt),
            lte(subscriptionItems.periodEnd, boundary),
          ),
        );
      const renewPlan = items.some(
        (row) =>
          row.subscription_items.product === "plan" &&
          row.subscription_items.renew &&
          row.invoices.status !== "open" &&
          row.invoices.status !== "credited",
      );
      const renewing = items
        .filter(
          (row) =>
            renewPlan &&
            row.subscription_items.renew &&
            (!["local_number", "toll_free_number"].includes(row.subscription_items.product) ||
              row.subscription_items.numberFulfilledAt !== null) &&
            row.invoices.status !== "open" &&
            row.invoices.status !== "credited",
        )
        .map((row) => row.subscription_items);
      const usage = await tx
        .select()
        .from(usageCharges)
        .innerJoin(usageLegs, eq(usageLegs.id, usageCharges.id))
        .where(
          and(
            eq(usageCharges.businessId, businessId),
            isNull(usageCharges.invoiceId),
            lt(usageLegs.endedAt, boundary),
          ),
        )
        .orderBy(asc(usageLegs.endedAt), asc(usageCharges.id));
      const invoiceId = randomUUID();
      const lines = [
        ...renewing.map((item) => ({
          description: `${subscriptionCatalog[item.product].description} (${item.quantity}) through ${end.toISOString()}`,
          amountCents: new Decimal(item.unitPrice)
            .times(String(item.quantity))
            .times("100")
            .toString(),
          sourceRef: item.id,
        })),
        ...usage.map(({ usage_charges: charge, usage_legs: leg }) => ({
          description: `Call ${leg.sessionId}, leg ${leg.sourceLegId}, ${leg.callee}, ended ${leg.endedAt.toISOString()}: ${charge.billableSeconds}s, ${charge.includedSeconds}s included`,
          amountCents: charge.chargeCents,
          sourceRef: charge.id,
        })),
      ];
      await billing.finalize(tx, {
        kind: "renewal",
        periodStart: boundary.toISOString(),
        periodEnd: end.toISOString(),
        businessId,
        requestId: invoiceId,
        items: lines.length
          ? lines
          : [
              {
                description: `No charges through ${boundary.toISOString()}`,
                amountCents: "0",
                sourceRef: null,
              },
            ],
      });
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
      for (let offset = 0; offset < usage.length; offset += 500)
        await tx
          .update(usageCharges)
          .set({ invoiceId })
          .where(
            inArray(
              usageCharges.id,
              usage.slice(offset, offset + 500).map((row) => row.usage_charges.id),
            ),
          );
      await tx
        .update(accounts)
        .set({ nextBillingAt: end })
        .where(eq(accounts.businessId, businessId));
    });
  }

  async function collectDue(businessId?: string) {
    const payable = await db
      .select({
        id: billingCycles.id,
        businessId: billingCycles.businessId,
        invoiceId: billingCycles.invoiceId,
      })
      .from(billingCycles)
      .innerJoin(invoices, eq(invoices.id, billingCycles.invoiceId))
      .where(
        and(
          eq(invoices.status, "open"),
          eq(invoices.collectionBlocked, false),
          lte(billingCycles.nextAttemptAt, new Date()),
          businessId ? eq(billingCycles.businessId, businessId) : undefined,
        ),
      )
      .orderBy(asc(billingCycles.nextAttemptAt))
      .limit(100);
    for (const row of payable) {
      const [claim] = await db
        .update(billingCycles)
        .set({ nextAttemptAt: new Date(Date.now() + 30_000) })
        .where(and(eq(billingCycles.id, row.id), lte(billingCycles.nextAttemptAt, new Date())))
        .returning();
      if (!claim) continue;
      try {
        await billing.collect(row.businessId, row.invoiceId);
      } catch {
        console.error("Scheduled collection failed", row.invoiceId);
      }
      const [latest] = await db
        .select({
          method: paymentAttempts.paymentMethodId,
          status: paymentAttempts.status,
          current: accounts.paymentMethodId,
        })
        .from(paymentAttempts)
        .innerJoin(accounts, eq(accounts.businessId, row.businessId))
        .where(eq(paymentAttempts.invoiceId, row.invoiceId))
        .orderBy(sql`${paymentAttempts.sequence} desc`)
        .limit(1);
      if (
        latest?.status === "pending" ||
        latest?.status === "requires_action" ||
        (latest?.status === "failed" && latest.method !== latest.current)
      )
        await db
          .update(billingCycles)
          .set({ nextAttemptAt: new Date(Date.now() + 5_000) })
          .where(eq(billingCycles.id, row.id));
      else if (latest?.status !== "succeeded")
        await db
          .update(billingCycles)
          .set({ nextAttemptAt: new Date(Date.now() + 15 * 60_000) })
          .where(eq(billingCycles.id, row.id));
    }
  }

  let running = false;
  return {
    async wake(businessId: string) {
      void collectDue(businessId).catch(() =>
        console.error("Card replacement collection failed", businessId),
      );
    },
    async recover() {
      if (running) return;
      running = true;
      try {
        const due = await db
          .select({ businessId: accounts.businessId })
          .from(accounts)
          .where(lte(accounts.nextBillingAt, new Date()))
          .orderBy(asc(accounts.nextBillingAt))
          .limit(100);
        for (const row of due) {
          try {
            await close(row.businessId);
          } catch {
            console.error("Billing period close failed", row.businessId);
          }
        }
        await collectDue();
      } finally {
        running = false;
      }
    },
  };
}

import { and, asc, eq, inArray, isNotNull, or, sql } from "drizzle-orm";
import type { database } from "@pbx/runtime/database";
import { event } from "@pbx/runtime/messaging";
import {
  accounts,
  billingCycles,
  invoices,
  outbox,
  subscriptionItems,
  subscriptionPeriods,
} from "./schema.ts";

type Database = Awaited<ReturnType<typeof database>>["db"];

export function billingPolicyService(db: Database) {
  async function refresh(businessId: string) {
    await db.transaction(async (tx) => {
      const [account] = await tx
        .select()
        .from(accounts)
        .where(eq(accounts.businessId, businessId))
        .for("update");
      if (!account) return;
      const [debt] = await tx
        .select({ boundary: billingCycles.periodStart })
        .from(billingCycles)
        .innerJoin(invoices, eq(invoices.id, billingCycles.invoiceId))
        .where(
          and(
            eq(billingCycles.businessId, businessId),
            eq(invoices.status, "open"),
            eq(invoices.collectionBlocked, false),
          ),
        )
        .orderBy(asc(billingCycles.periodStart))
        .limit(1);
      const [coverage] = await tx
        .select({ end: sql<Date | null>`max(${subscriptionPeriods.periodEnd})` })
        .from(subscriptionPeriods)
        .innerJoin(subscriptionItems, eq(subscriptionItems.id, subscriptionPeriods.subscriptionId))
        .innerJoin(invoices, eq(invoices.id, subscriptionPeriods.invoiceId))
        .where(
          and(
            eq(subscriptionItems.businessId, businessId),
            eq(subscriptionItems.product, "plan"),
            eq(invoices.status, "paid"),
          ),
        );
      const paidThrough =
        coverage?.end && (!account.paidThrough || new Date(coverage.end) > account.paidThrough)
          ? new Date(coverage.end)
          : account.paidThrough;
      const addOns = await tx
        .select({
          product: subscriptionItems.product,
          end: sql<string>`max(${subscriptionPeriods.periodEnd})`,
        })
        .from(subscriptionPeriods)
        .innerJoin(subscriptionItems, eq(subscriptionItems.id, subscriptionPeriods.subscriptionId))
        .innerJoin(invoices, eq(invoices.id, subscriptionPeriods.invoiceId))
        .where(
          and(
            eq(subscriptionItems.businessId, businessId),
            inArray(subscriptionItems.product, ["call_recording", "international_calling"]),
            eq(invoices.status, "paid"),
          ),
        )
        .groupBy(subscriptionItems.product);
      const through = (product: string) => {
        const end = addOns.find((row) => row.product === product)?.end;
        return end ? new Date(end) : null;
      };
      const callRecordingThrough = through("call_recording");
      const internationalCallingThrough = through("international_calling");
      const boundary = debt?.boundary ?? paidThrough;
      const pastDueAt = boundary ? new Date(boundary.getTime() + 24 * 60 * 60_000) : null;
      const status =
        !paidThrough && !debt
          ? account.status
          : pastDueAt && pastDueAt.getTime() <= Date.now()
            ? "past_due"
            : "active";
      if (
        account.policyPublished &&
        status === account.status &&
        paidThrough?.getTime() === account.paidThrough?.getTime() &&
        pastDueAt?.getTime() === account.pastDueAt?.getTime() &&
        callRecordingThrough?.getTime() === account.callRecordingThrough?.getTime() &&
        internationalCallingThrough?.getTime() === account.internationalCallingThrough?.getTime()
      )
        return;
      const revision = account.revision + 1;
      await tx
        .update(accounts)
        .set({
          status,
          pastDueAt,
          paidThrough,
          callRecordingThrough,
          internationalCallingThrough,
          policyPublished: true,
          revision,
        })
        .where(eq(accounts.businessId, businessId));
      await tx.insert(outbox).values(
        event("billing.account.updated", businessId, revision, {
          businessId,
          status,
          pastDueAt: pastDueAt?.toISOString() ?? null,
          addOns: {
            callRecording: callRecordingThrough?.toISOString() ?? null,
            internationalCalling: internationalCallingThrough?.toISOString() ?? null,
          },
          revision,
        }),
      );
    });
  }
  return {
    refresh,
    async recover() {
      const rows = await db
        .selectDistinct({ businessId: accounts.businessId })
        .from(accounts)
        .leftJoin(billingCycles, eq(billingCycles.businessId, accounts.businessId))
        .leftJoin(invoices, eq(invoices.id, billingCycles.invoiceId))
        .where(
          or(
            eq(accounts.policyPublished, false),
            isNotNull(accounts.pastDueAt),
            eq(invoices.status, "open"),
          ),
        );
      for (const row of rows) {
        try {
          await refresh(row.businessId);
        } catch {
          console.error("Billing policy reconciliation failed", row.businessId);
        }
      }
    },
  };
}

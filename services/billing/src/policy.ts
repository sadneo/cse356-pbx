import { and, asc, eq, gt, inArray, isNotNull, isNull, lte, ne, or, sql } from "drizzle-orm";
import { event } from "@pbx/runtime/messaging";
import { pastDueGrace } from "./period.ts";
import { coverageInvoiceStatuses } from "./account.ts";
import {
  accounts,
  billingCycles,
  invoices,
  outbox,
  subscriptionItems,
  subscriptionPeriods,
  type Database,
} from "./schema.ts";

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
            inArray(invoices.status, coverageInvoiceStatuses),
          ),
        );
      const now = new Date();
      const [recordingPeriod] = await tx
        .select({ id: subscriptionItems.id })
        .from(subscriptionPeriods)
        .innerJoin(subscriptionItems, eq(subscriptionItems.id, subscriptionPeriods.subscriptionId))
        .innerJoin(invoices, eq(invoices.id, subscriptionPeriods.invoiceId))
        .where(
          and(
            eq(subscriptionItems.businessId, businessId),
            eq(subscriptionItems.product, "call_recording"),
            isNull(subscriptionItems.retiredAt),
            eq(invoices.status, "paid"),
            lte(subscriptionPeriods.periodStart, now),
            gt(subscriptionPeriods.periodEnd, now),
          ),
        )
        .limit(1);
      const recording = recordingPeriod !== undefined;
      const paidThrough =
        coverage?.end && (!account.paidThrough || new Date(coverage.end) > account.paidThrough)
          ? new Date(coverage.end)
          : account.paidThrough;
      const boundary = debt?.boundary ?? paidThrough;
      const pastDueAt = boundary ? new Date(boundary.getTime() + pastDueGrace) : null;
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
        recording === account.recording
      )
        return;
      const revision = account.revision + 1;
      await tx
        .update(accounts)
        .set({ status, pastDueAt, paidThrough, policyPublished: true, recording, revision })
        .where(eq(accounts.businessId, businessId));
      await tx.insert(outbox).values(
        event("billing.account.updated", businessId, revision, {
          businessId,
          status,
          pastDueAt: pastDueAt?.toISOString() ?? null,
          recording,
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
        // Recording starts and ends with paid periods, so live add-ons are re-checked each scan.
        .leftJoin(
          subscriptionItems,
          and(
            eq(subscriptionItems.businessId, accounts.businessId),
            eq(subscriptionItems.product, "call_recording"),
            isNull(subscriptionItems.retiredAt),
          ),
        )
        .where(
          or(
            eq(accounts.policyPublished, false),
            and(ne(accounts.status, "past_due"), lte(accounts.pastDueAt, new Date())),
            eq(accounts.recording, true),
            isNotNull(subscriptionItems.id),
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

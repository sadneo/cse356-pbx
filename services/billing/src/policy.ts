import { and, asc, eq, isNotNull, or } from "drizzle-orm";
import type { database } from "@pbx/runtime/database";
import { event } from "@pbx/runtime/messaging";
import { accounts, billingCycles, invoices, outbox } from "./schema.ts";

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
      const pastDueAt = debt ? new Date(debt.boundary.getTime() + 24 * 60 * 60_000) : null;
      const status = pastDueAt
        ? pastDueAt.getTime() <= Date.now()
          ? "past_due"
          : "active"
        : account.pastDueAt
          ? "active"
          : account.status;
      if (
        account.policyPublished &&
        status === account.status &&
        pastDueAt?.getTime() === account.pastDueAt?.getTime()
      )
        return;
      const revision = account.revision + 1;
      await tx
        .update(accounts)
        .set({ status, pastDueAt, policyPublished: true, revision })
        .where(eq(accounts.businessId, businessId));
      await tx.insert(outbox).values(
        event("billing.account.updated", businessId, revision, {
          businessId,
          status,
          pastDueAt: pastDueAt?.toISOString() ?? null,
          revision,
        }),
      );
    });
  }
  let running = false;
  return {
    refresh,
    async recover() {
      if (running) return;
      running = true;
      try {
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
      } finally {
        running = false;
      }
    },
  };
}

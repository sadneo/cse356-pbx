import { and, asc, desc, eq, gt, gte, inArray, isNull, lt, lte, or, sql } from "drizzle-orm";
import { ORPCError } from "@orpc/server";
import { Temporal } from "temporal-polyfill";
import type { database } from "@pbx/runtime/database";
import { event } from "@pbx/runtime/messaging";
import { callLegSchema } from "@pbx/contracts/api";
import { pricing, rateDecks } from "./catalog.ts";
import { Decimal } from "./decimal.ts";
import { periodContaining } from "./period.ts";
import { rateLeg } from "./rating.ts";
import {
  accounts,
  invoices,
  outbox,
  subscriptionItems,
  subscriptionPeriods,
  usageCharges,
  usageLegs,
  usagePeriods,
} from "./schema.ts";

type Database = Awaited<ReturnType<typeof database>>["db"];
type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

async function plans(tx: Database | Transaction, businessId: string, at: Date) {
  return tx
    .select()
    .from(subscriptionItems)
    .leftJoin(
      subscriptionPeriods,
      and(
        eq(subscriptionPeriods.subscriptionId, subscriptionItems.id),
        lte(subscriptionPeriods.periodStart, at),
        gt(subscriptionPeriods.periodEnd, at),
      ),
    )
    .innerJoin(
      invoices,
      sql`${invoices.id} = coalesce(${subscriptionPeriods.invoiceId}, ${subscriptionItems.initialInvoiceId})`,
    )
    .where(
      and(
        eq(subscriptionItems.businessId, businessId),
        eq(subscriptionItems.product, "plan"),
        lte(subscriptionItems.effectiveAt, at),
        sql`coalesce(${subscriptionPeriods.periodStart}, ${subscriptionItems.periodStart}) <= ${at.toISOString()}::timestamptz`,
        sql`coalesce(${subscriptionPeriods.periodEnd}, ${subscriptionItems.periodEnd}) > ${at.toISOString()}::timestamptz`,
        or(isNull(subscriptionItems.retiredAt), gt(subscriptionItems.retiredAt, at)),
      ),
    )
    .orderBy(desc(subscriptionItems.effectiveAt));
}

function accepted(rows: Awaited<ReturnType<typeof plans>>) {
  return rows.find((row) => ["paid", "deferred", "carried_forward"].includes(row.invoices.status))
    ?.subscription_items;
}

function periodFor(account: typeof accounts.$inferSelect, at: Date) {
  if (!account.signedUpAt)
    throw new ORPCError("NOT_FOUND", { message: "Billing account not provisioned" });
  const period = periodContaining(
    Temporal.Instant.from(account.signedUpAt.toISOString()),
    account.timezone,
    Temporal.Instant.from(at.toISOString()),
  );
  return {
    periodStart: new Date(period.start.toString()),
    periodEnd: new Date(period.end.toString()),
  };
}

export function usageService(db: Database) {
  async function rate(id: string) {
    const [candidate] = await db
      .select({ businessId: usageLegs.businessId })
      .from(usageLegs)
      .where(eq(usageLegs.id, id));
    if (!candidate) return;
    await db.transaction(async (tx) => {
      const [account] = await tx
        .select()
        .from(accounts)
        .where(eq(accounts.businessId, candidate.businessId))
        .for("update");
      const [row] = await tx.select().from(usageLegs).where(eq(usageLegs.id, id)).for("update");
      if (!row || row.ratingStatus !== "pending") return;
      if (!account?.signedUpAt) {
        await tx
          .update(usageLegs)
          .set({ nextRatingAt: new Date(Date.now() + 5_000) })
          .where(eq(usageLegs.id, id));
        return;
      }
      const review = async (reason: string) => {
        await tx
          .update(usageLegs)
          .set({ ratingStatus: "needs_review", ratingError: reason })
          .where(eq(usageLegs.id, id));
      };
      const parsed = callLegSchema.safeParse(row.payload);
      if (!parsed.success) return review("Accounting payload is unavailable or invalid");
      const leg = parsed.data;
      if (
        leg.businessId !== row.businessId ||
        leg.source !== row.source ||
        leg.sourceLegId !== row.sourceLegId ||
        leg.sessionId !== row.sessionId
      )
        return review("Accounting payload does not match its stored identity");
      if (row.endedAt.getTime() < account.signedUpAt.getTime())
        return review("Call ended before account signup");
      const period = periodFor(account, row.endedAt);
      const planRows = await plans(tx, row.businessId, row.endedAt);
      const plan = accepted(planRows);
      if (
        !plan &&
        leg.external &&
        leg.vendor === "us" &&
        leg.answeredSeconds > 0 &&
        planRows.some((item) => item.invoices.status === "open")
      ) {
        await tx
          .update(usageLegs)
          .set({
            nextRatingAt: new Date(Date.now() + 5_000),
            ratingError: "Waiting for plan payment",
          })
          .where(eq(usageLegs.id, id));
        return;
      }
      let didTollFree = false;
      if (
        !leg.external &&
        leg.direction === "incoming" &&
        leg.did !== null &&
        leg.answeredSeconds > 0
      ) {
        const [number] = await tx
          .select()
          .from(subscriptionItems)
          .leftJoin(
            subscriptionPeriods,
            and(
              eq(subscriptionPeriods.subscriptionId, subscriptionItems.id),
              lte(subscriptionPeriods.periodStart, row.endedAt),
              gt(subscriptionPeriods.periodEnd, row.endedAt),
            ),
          )
          .innerJoin(
            invoices,
            sql`${invoices.id} = coalesce(${subscriptionPeriods.invoiceId}, ${subscriptionItems.initialInvoiceId})`,
          )
          .where(
            and(
              eq(subscriptionItems.businessId, row.businessId),
              eq(subscriptionItems.resourceRef, leg.did),
              inArray(subscriptionItems.product, ["local_number", "toll_free_number"]),
              lte(subscriptionItems.effectiveAt, row.endedAt),
              sql`coalesce(${subscriptionPeriods.periodEnd}, ${subscriptionItems.periodEnd}) > ${row.endedAt.toISOString()}::timestamptz`,
              or(isNull(subscriptionItems.retiredAt), gt(subscriptionItems.retiredAt, row.endedAt)),
              inArray(invoices.status, ["paid", "deferred", "carried_forward"]),
            ),
          )
          .orderBy(desc(subscriptionItems.effectiveAt))
          .limit(1);
        if (!number) return review("Incoming DID has no accepted number subscription");
        didTollFree = number.subscription_items.product === "toll_free_number";
      }
      await tx
        .insert(usagePeriods)
        .values({ businessId: row.businessId, ...period })
        .onConflictDoNothing();
      const [balance] = await tx
        .select()
        .from(usagePeriods)
        .where(
          and(
            eq(usagePeriods.businessId, row.businessId),
            eq(usagePeriods.periodStart, period.periodStart),
          ),
        )
        .for("update");
      if (!balance) throw new ORPCError("INTERNAL_SERVER_ERROR");
      const grant = balance.planSubscriptionId
        ? balance.includedSeconds
        : (plan?.includedUsMinutes ?? 0) * 60;
      const result = rateLeg({
        leg,
        didTollFree,
        includedSecondsRemaining: plan ? Math.max(0, grant - balance.usedSeconds) : 0,
        decks: rateDecks,
        prices: pricing.usage,
        tollFreeInCostPerMinute: "0.025",
      });
      if (result.kind === "unrateable") return review(result.reason);
      const included = result.kind === "free" ? 0 : result.includedSeconds;
      const charged = result.kind === "free" ? 0 : result.chargedSeconds;
      await tx.insert(usageCharges).values({
        id,
        businessId: row.businessId,
        ...period,
        kind: result.kind,
        billableSeconds: result.billableSeconds,
        includedSeconds: included,
        chargedSeconds: charged,
        customerRatePerMinute: result.customerRatePerMinute,
        vendorRatePerMinute: result.vendorRatePerMinute,
        costCents: result.costCents,
        chargeCents: result.chargeCents,
      });
      await tx
        .update(usagePeriods)
        .set({
          planSubscriptionId: balance.planSubscriptionId ?? plan?.id ?? null,
          includedSeconds: grant,
          usedSeconds: balance.usedSeconds + included,
        })
        .where(
          and(
            eq(usagePeriods.businessId, row.businessId),
            eq(usagePeriods.periodStart, period.periodStart),
          ),
        );
      await tx
        .update(usageLegs)
        .set({ ratingStatus: "rated", ratingError: null })
        .where(eq(usageLegs.id, id));
      await tx.insert(outbox).values(
        event("call.leg.rated", leg.sessionId, 1, {
          usageId: id,
          leg,
          costCents: result.costCents,
          chargeCents: result.chargeCents,
        }),
      );
    });
  }

  let running = false;
  async function recover() {
    if (running) return;
    running = true;
    try {
      const due = await db
        .select({ id: usageLegs.id })
        .from(usageLegs)
        .where(and(eq(usageLegs.ratingStatus, "pending"), lte(usageLegs.nextRatingAt, new Date())))
        .orderBy(asc(usageLegs.endedAt), asc(usageLegs.id))
        .limit(100);
      for (const row of due) {
        try {
          await rate(row.id);
        } catch {
          console.error("Usage rating failed", row.id);
          await db
            .update(usageLegs)
            .set({ nextRatingAt: new Date(Date.now() + 5_000) })
            .where(and(eq(usageLegs.id, row.id), eq(usageLegs.ratingStatus, "pending")));
        }
      }
    } finally {
      running = false;
    }
  }

  return {
    recover,
    summary: async (businessId: string) =>
      db.transaction(async (tx) => {
        const [account] = await tx
          .select()
          .from(accounts)
          .where(eq(accounts.businessId, businessId))
          .for("update");
        if (!account?.signedUpAt)
          throw new ORPCError("NOT_FOUND", { message: "Billing account not provisioned" });
        const at = new Date();
        const period = periodFor(account, at);
        const [balance] = await tx
          .select()
          .from(usagePeriods)
          .where(
            and(
              eq(usagePeriods.businessId, businessId),
              eq(usagePeriods.periodStart, period.periodStart),
            ),
          );
        const plan = accepted(await plans(tx, businessId, at));
        const included = balance?.planSubscriptionId
          ? balance.includedSeconds
          : (plan?.includedUsMinutes ?? 0) * 60;
        const used = balance?.usedSeconds ?? 0;
        const [totals] = await tx
          .select({ chargeCents: sql<string>`coalesce(sum(${usageCharges.chargeCents}), 0)::text` })
          .from(usageCharges)
          .where(
            and(
              eq(usageCharges.businessId, businessId),
              eq(usageCharges.periodStart, period.periodStart),
            ),
          );
        const [unresolved] = await tx
          .select({
            pendingLegs: sql<number>`count(*) filter (where ${usageLegs.ratingStatus} = 'pending')::int`,
            reviewLegs: sql<number>`count(*) filter (where ${usageLegs.ratingStatus} = 'needs_review')::int`,
          })
          .from(usageLegs)
          .where(
            and(
              eq(usageLegs.businessId, businessId),
              gte(usageLegs.endedAt, period.periodStart),
              lt(usageLegs.endedAt, period.periodEnd),
            ),
          );
        return {
          periodStart: period.periodStart.toISOString(),
          periodEnd: period.periodEnd.toISOString(),
          includedSeconds: included,
          usedSeconds: used,
          remainingSeconds: Math.max(0, included - used),
          chargeCents: new Decimal(totals?.chargeCents ?? "0").toString(),
          pendingLegs: unresolved?.pendingLegs ?? 0,
          reviewLegs: unresolved?.reviewLegs ?? 0,
        };
      }),
    list: async (businessId: string, limit: number, offset: number) => {
      const rows = await db
        .select({
          id: usageCharges.id,
          sessionId: usageLegs.sessionId,
          sourceLegId: usageLegs.sourceLegId,
          callee: usageLegs.callee,
          endedAt: usageLegs.endedAt,
          kind: usageCharges.kind,
          billableSeconds: usageCharges.billableSeconds,
          includedSeconds: usageCharges.includedSeconds,
          chargedSeconds: usageCharges.chargedSeconds,
          chargeCents: usageCharges.chargeCents,
          periodStart: usageCharges.periodStart,
          periodEnd: usageCharges.periodEnd,
          invoiceId: usageCharges.invoiceId,
        })
        .from(usageCharges)
        .innerJoin(usageLegs, eq(usageLegs.id, usageCharges.id))
        .where(eq(usageCharges.businessId, businessId))
        .orderBy(desc(usageLegs.endedAt), desc(usageCharges.id))
        .limit(limit + 1)
        .offset(offset);
      return {
        items: rows.slice(0, limit).map((row) => ({
          ...row,
          endedAt: row.endedAt.toISOString(),
          periodStart: row.periodStart.toISOString(),
          periodEnd: row.periodEnd.toISOString(),
        })),
        nextOffset: rows.length > limit ? offset + limit : null,
      };
    },
  };
}

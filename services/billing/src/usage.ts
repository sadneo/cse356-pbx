import { and, asc, desc, eq, gt, gte, inArray, isNull, lt, lte, or, sql } from "drizzle-orm";
import { ORPCError } from "@orpc/server";
import { event } from "@pbx/runtime/messaging";
import { mayCharge } from "@pbx/contracts";
import { callLegSchema, numberSubscriptionProducts } from "@pbx/contracts/api";
import { rateDecks, tollFreeInCostPerMinute } from "./catalog.ts";
import { pricesAt } from "./prices.ts";
import { salePrices } from "./flash-sale.ts";
import { Decimal } from "./decimal.ts";
import { periodDates } from "./period.ts";
import { coveredBy } from "./account.ts";
import { rateLeg } from "./rating.ts";
import {
  accounts,
  invoices,
  outbox,
  paymentAttempts,
  subscriptionItems,
  subscriptionPeriods,
  usageLegs,
  usagePeriods,
  periodInvoice,
  rated,
  isDue,
  type Database,
  type Transaction,
} from "./schema.ts";
import { logger } from "@pbx/runtime/log";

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
    .innerJoin(invoices, periodInvoice)
    .leftJoin(
      paymentAttempts,
      eq(
        paymentAttempts.id,
        tx
          .select({ id: paymentAttempts.id })
          .from(paymentAttempts)
          .where(eq(paymentAttempts.invoiceId, invoices.id))
          .orderBy(desc(paymentAttempts.sequence))
          .limit(1),
      ),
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
  return rows.find(
    ({ invoices: invoice }) =>
      coveredBy(invoice.status) || (invoice.kind === "renewal" && invoice.status === "open"),
  )?.subscription_items;
}

/** The connection's lock_timeout expired while waiting for a row another transaction holds. */
function lockTimedOut(error: unknown) {
  const { code, cause } = error as { code?: string; cause?: { code?: string } };
  return (code ?? cause?.code) === "55P03";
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
      // A renewal still itemizing has fixed its calls and total; a late leg from its period waits
      // and goes on the next invoice.
      const [itemizing] = await tx
        .select({ id: invoices.id })
        .from(invoices)
        .where(
          and(
            eq(invoices.businessId, row.businessId),
            eq(invoices.itemizing, true),
            gt(invoices.periodStart, row.endedAt),
          ),
        )
        .limit(1);
      if (!account?.signedUpAt || itemizing) {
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
      const period = periodDates(account.signedUpAt, account.timezone, row.endedAt);
      const planRows = await plans(tx, row.businessId, row.endedAt);
      const plan = accepted(planRows);
      const renewalPending = account.nextBillingAt !== null && row.endedAt >= account.nextBillingAt;
      if (
        renewalPending ||
        (!plan &&
          leg.external &&
          leg.vendor === "us" &&
          leg.answeredSeconds > 0 &&
          planRows.some(
            (item) =>
              item.invoices.kind === "purchase" &&
              item.invoices.status === "open" &&
              (item.subscription_items.periodEnd.getTime() > Date.now() ||
                (item.payment_attempts !== null && item.payment_attempts.status !== "failed")),
          ))
      ) {
        await tx
          .update(usageLegs)
          .set({
            nextRatingAt: new Date(Date.now() + 5_000),
            ratingError: renewalPending
              ? "Waiting for billing period renewal"
              : "Waiting for plan payment",
          })
          .where(eq(usageLegs.id, id));
        return;
      }
      let didTollFree = false;
      if (!leg.external && leg.did !== null && mayCharge(leg)) {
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
          .where(
            and(
              eq(subscriptionItems.businessId, row.businessId),
              eq(subscriptionItems.resourceRef, leg.did),
              inArray(subscriptionItems.product, [...numberSubscriptionProducts]),
              lte(subscriptionItems.effectiveAt, row.endedAt),
              sql`coalesce(${subscriptionPeriods.periodEnd}, ${subscriptionItems.periodEnd}) > ${row.endedAt.toISOString()}::timestamptz`,
              or(isNull(subscriptionItems.retiredAt), gt(subscriptionItems.retiredAt, row.endedAt)),
              lte(subscriptionItems.numberFulfilledAt, row.endedAt),
            ),
          )
          .orderBy(desc(subscriptionItems.effectiveAt))
          .limit(1);
        if (!number) return review("Incoming DID has no fulfilled number subscription");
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
      // A call that starts inside a sale window is rated at that sale's prices.
      const sale = (await pricesAt(tx, row.startedAt ?? row.answeredAt ?? row.endedAt)).flashSale;
      const priceList = await pricesAt(tx, row.answeredAt ?? row.endedAt);
      const result = rateLeg({
        leg,
        didTollFree,
        includedSecondsRemaining: plan ? Math.max(0, grant - balance.usedSeconds) : 0,
        decks: rateDecks,
        // The price list live when the call was answered, not when it is rated.
        prices: (sale.active
          ? salePrices(priceList.regularPrices, sale.multiplier)
          : priceList.regularPrices
        ).usage,
        tollFreeInCostPerMinute: tollFreeInCostPerMinute(leg.did),
      });
      if (result.kind === "unrateable") return review(result.reason);
      const prepaid = priceList.prices.prepaid !== undefined;
      if (prepaid && new Decimal(result.chargeCents).gt("0"))
        await tx
          .update(accounts)
          .set({ creditCents: sql`${accounts.creditCents} - ${result.chargeCents}::numeric` })
          .where(eq(accounts.businessId, row.businessId));
      const included = result.kind === "free" ? 0 : result.includedSeconds;
      const charged = result.kind === "free" ? 0 : result.chargedSeconds;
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
      // A free leg is no usage: invoices and reports list only legs that may be charged, so its
      // row goes once the rated event records its zero charge in call history.
      if (result.kind === "free") await tx.delete(usageLegs).where(eq(usageLegs.id, id));
      else
        await tx
          .update(usageLegs)
          // The rated event carries the leg; the columns keep what reports read.
          .set({
            ratingStatus: "rated",
            ratingError: null,
            payload: null,
            ...period,
            kind: result.kind,
            billableSeconds: result.billableSeconds,
            includedSeconds: included,
            chargedSeconds: charged,
            customerRatePerMinute: result.customerRatePerMinute,
            vendorRatePerMinute: result.vendorRatePerMinute,
            costCents: result.costCents,
            chargeCents: result.chargeCents,
            prepaid,
            ratedAt: new Date(),
          })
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

  /**
   * Rates legs in order. When an account stays locked past the lock timeout (a period close holds
   * it for minutes), its pending legs move behind other accounts' legs instead of each waiting out
   * the timeout.
   */
  async function rateEach(legs: { id: string; businessId: string }[]) {
    const busy = new Set<string>();
    for (const leg of legs) {
      if (busy.has(leg.businessId)) continue;
      try {
        await rate(leg.id);
      } catch (error) {
        const pending = eq(usageLegs.ratingStatus, "pending");
        const retryAt = new Date(Date.now() + 5_000);
        if (lockTimedOut(error)) {
          busy.add(leg.businessId);
          logger.warn({ businessId: leg.businessId }, "usage_rating_deferred");
          await db
            .update(usageLegs)
            .set({ nextRatingAt: retryAt })
            .where(and(eq(usageLegs.businessId, leg.businessId), pending));
        } else {
          logger.error({ err: error, usageLegId: leg.id }, "Usage rating failed");
          await db
            .update(usageLegs)
            .set({ nextRatingAt: retryAt })
            .where(and(eq(usageLegs.id, leg.id), pending));
        }
      }
    }
  }

  async function recover() {
    await rateEach(
      await db
        .select({ id: usageLegs.id, businessId: usageLegs.businessId })
        .from(usageLegs)
        .where(and(eq(usageLegs.ratingStatus, "pending"), isDue(usageLegs.nextRatingAt)))
        .orderBy(asc(usageLegs.nextRatingAt), asc(usageLegs.id))
        .limit(100),
    );
  }

  return {
    rate,
    rateEach,
    recover,
    // One snapshot gives consistent totals without waiting on rating or a period close.
    summary: async (businessId: string) =>
      db.transaction(
        async (tx) => {
          const [account] = await tx
            .select()
            .from(accounts)
            .where(eq(accounts.businessId, businessId));
          if (!account?.signedUpAt)
            throw new ORPCError("NOT_FOUND", { message: "Billing account not provisioned" });
          const at = new Date();
          const period = periodDates(account.signedUpAt, account.timezone, at);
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
            .select({ chargeCents: sql<string>`coalesce(sum(${usageLegs.chargeCents}), 0)::text` })
            .from(usageLegs)
            .where(
              and(
                eq(usageLegs.businessId, businessId),
                // A leg's period contains its end, so this bound lets the scan start at the period.
                gte(usageLegs.endedAt, period.periodStart),
                eq(usageLegs.periodStart, period.periodStart),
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
        },
        { isolationLevel: "repeatable read", accessMode: "read only" },
      ),
    list: async (businessId: string, limit: number, offset: number) => {
      const rows = await db
        .select({
          id: usageLegs.id,
          sessionId: usageLegs.sessionId,
          sourceLegId: usageLegs.sourceLegId,
          callee: usageLegs.callee,
          endedAt: usageLegs.endedAt,
          kind: usageLegs.kind,
          billableSeconds: usageLegs.billableSeconds,
          includedSeconds: usageLegs.includedSeconds,
          chargedSeconds: usageLegs.chargedSeconds,
          chargeCents: usageLegs.chargeCents,
          periodStart: usageLegs.periodStart,
          periodEnd: usageLegs.periodEnd,
          invoiceId: usageLegs.invoiceId,
          prepaid: usageLegs.prepaid,
        })
        .from(usageLegs)
        .where(and(eq(usageLegs.businessId, businessId), eq(usageLegs.ratingStatus, "rated")))
        .orderBy(desc(usageLegs.endedAt), desc(usageLegs.id))
        .limit(limit + 1)
        .offset(offset);
      return {
        items: rows.slice(0, limit).map(({ invoiceId, prepaid, ...charge }) => {
          const row = rated(charge);
          return {
            ...row,
            invoiceId,
            prepaid,
            endedAt: row.endedAt.toISOString(),
            periodStart: row.periodStart.toISOString(),
            periodEnd: row.periodEnd.toISOString(),
          };
        }),
        nextOffset: rows.length > limit ? offset + limit : null,
      };
    },
  };
}

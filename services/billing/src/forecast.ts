import { and, eq, isNull, lt, ne, sql } from "drizzle-orm";
import { Temporal } from "temporal-polyfill";
import { Decimal } from "./decimal.ts";
import { chargeableNow, periodDates } from "./period.ts";
import { renewingSubscriptions } from "./subscriptions.ts";
import { subscriptionPrice } from "./catalog.ts";
import { pricesAt } from "./prices.ts";
import {
  accounts,
  currentSubscriptions,
  invoices,
  subscriptionItems,
  usageCharges,
  usageLegs,
  type Database,
} from "./schema.ts";

const timezone = "America/New_York" as const;

export async function revenueForecast(db: Database, days: number, at = new Date()) {
  const today = Temporal.Instant.fromEpochMilliseconds(at.getTime())
    .toZonedDateTimeISO(timezone)
    .toPlainDate();
  const end = new Date(today.add({ days }).toZonedDateTime(timezone).epochMilliseconds);
  const rows = Array.from({ length: days }, (_, index) => ({
    date: today.add({ days: index }).toString(),
    recurringCents: new Decimal("0"),
    knownUsageCents: new Decimal("0"),
    deferredCents: new Decimal("0"),
    expectedChargeCents: new Decimal("0"),
  }));
  return db.transaction(
    async (tx) => {
      const businesses = await tx
        .select()
        .from(accounts)
        .where(and(ne(accounts.status, "pending"), lt(accounts.nextBillingAt, end)));
      const subscriptions = await currentSubscriptions(tx).where(
        isNull(subscriptionItems.retiredAt),
      );
      const boundaryPrices = new Map<number, Awaited<ReturnType<typeof pricesAt>>>();
      const balances = await tx
        .select({
          businessId: invoices.businessId,
          amount: sql<string>`sum(${invoices.exactAmountCents} - ${invoices.creditedAmountCents})::text`,
        })
        .from(invoices)
        .where(and(eq(invoices.status, "deferred"), eq(invoices.collectionBlocked, false)))
        .groupBy(invoices.businessId);
      const usage = await tx
        .select({
          businessId: usageCharges.businessId,
          amount: usageCharges.chargeCents,
          endedAt: usageLegs.endedAt,
        })
        .from(usageCharges)
        .innerJoin(usageLegs, eq(usageLegs.id, usageCharges.id))
        .where(isNull(usageCharges.invoiceId));
      const [open] = await tx
        .select({
          amount: sql<string>`coalesce(sum(${invoices.totalCents} - ${invoices.creditedAmountCents}), 0)::text`,
        })
        .from(invoices)
        .where(and(eq(invoices.status, "open"), eq(invoices.collectionBlocked, false)));
      const byBusiness = Map.groupBy(subscriptions, (row) => row.subscription_items.businessId);
      const unbilled = Map.groupBy(usage, (row) => row.businessId);
      const deferred = new Map(balances.map((row) => [row.businessId, row.amount]));
      for (const account of businesses) {
        if (!account.signedUpAt || !account.nextBillingAt) continue;
        let boundary = account.nextBillingAt;
        let items: Parameters<typeof renewingSubscriptions>[0] =
          byBusiness.get(account.businessId) ?? [];
        let carry = new Decimal(deferred.get(account.businessId) ?? "0");
        let pendingUsage = unbilled.get(account.businessId) ?? [];
        let first = true;
        while (boundary < end) {
          const timestamp = boundary.getTime();
          if (!boundaryPrices.has(timestamp))
            boundaryPrices.set(timestamp, await pricesAt(tx, boundary));
          const prices = boundaryPrices.get(timestamp)!.regularPrices;
          const renewing = renewingSubscriptions(
            items.filter((row) => row.subscription_items.periodEnd <= boundary),
          );
          const recurring = renewing.reduce(
            (total, item) =>
              total.plus(
                new Decimal(subscriptionPrice(prices, item.product))
                  .times(String(item.quantity))
                  .times("100"),
              ),
            new Decimal("0"),
          );
          const knownUsage = pendingUsage
            .filter((row) => row.endedAt < boundary)
            .reduce((total, row) => total.plus(row.amount), new Decimal("0"));
          pendingUsage = pendingUsage.filter((row) => row.endedAt >= boundary);
          const date = Temporal.Instant.fromEpochMilliseconds(
            Math.max(boundary.getTime(), at.getTime()),
          )
            .toZonedDateTimeISO(timezone)
            .toPlainDate()
            .toString();
          const bucket = rows.find((row) => row.date === date)!;
          bucket.recurringCents = bucket.recurringCents.plus(recurring);
          bucket.knownUsageCents = bucket.knownUsageCents.plus(knownUsage);
          if (first) bucket.deferredCents = bucket.deferredCents.plus(carry);
          const total = recurring.plus(knownUsage).plus(carry);
          const rounded = total.round(0, Decimal.roundDown);
          if (chargeableNow(rounded.toString())) {
            bucket.expectedChargeCents = bucket.expectedChargeCents.plus(rounded);
            carry = new Decimal("0");
          } else carry = total;
          first = false;
          const next = periodDates(account.signedUpAt, account.timezone, boundary).periodEnd;
          items = [
            ...items.filter((row) => row.subscription_items.periodEnd > boundary),
            ...renewing.map((item) => ({
              subscription_items: { ...item, periodEnd: next },
              invoices: { status: "paid" },
            })),
          ];
          boundary = next;
        }
      }
      return {
        asOf: at.toISOString(),
        timezone,
        outstandingCents: open?.amount ?? "0",
        days: rows.map((row) => ({
          date: row.date,
          recurringCents: row.recurringCents.toString(),
          knownUsageCents: row.knownUsageCents.toString(),
          deferredCents: row.deferredCents.toString(),
          expectedChargeCents: row.expectedChargeCents.toString(),
        })),
      };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

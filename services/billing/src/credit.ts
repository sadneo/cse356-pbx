import { randomUUID } from "node:crypto";
import { and, asc, eq, exists, isNull, lt, notExists, sql } from "drizzle-orm";
import type { PriceList } from "@pbx/contracts/api";
import { logger } from "@pbx/runtime/log";
import { Decimal } from "./decimal.ts";
import { currentPrices } from "./prices.ts";
import type { invoiceService } from "./invoices.ts";
import {
  accounts,
  billingCycles,
  invoices,
  subscriptionItems,
  type Database,
  type Transaction,
} from "./schema.ts";

type Prepaid = NonNullable<PriceList["prepaid"]>;

/**
 * An account's top-up in whole cents: the price per 10 extensions times extensions / 10, rounded
 * up and at least once (PROJECT.md section 5), with fractional cents rounded down.
 */
export function topUpCents(prepaid: Prepaid, extensions: number) {
  const units = Math.max(1, Math.ceil(extensions / 10));
  return new Decimal(prepaid.topUpPer10Extensions)
    .times(String(units))
    .times("100")
    .round(0, Decimal.roundDown)
    .toString();
}

/** Adds a paid invoice's credit to its account, in the transaction that marks it paid. */
export async function grantCredit(tx: Transaction, invoiceId: string) {
  await tx
    .update(accounts)
    .set({ creditCents: sql`${accounts.creditCents} + ${invoices.creditCents}` })
    .from(invoices)
    .where(
      and(
        eq(invoices.id, invoiceId),
        eq(accounts.businessId, invoices.businessId),
        sql`${invoices.creditCents} > 0`,
      ),
    );
}

const openTopUp = (businessId: typeof accounts.businessId | string) =>
  and(
    eq(invoices.businessId, businessId),
    eq(invoices.kind, "top_up"),
    eq(invoices.status, "open"),
  );

/**
 * Charges the top-up for active accounts whose credit is below the live threshold. Departed
 * businesses and accounts without a current plan get none.
 */
export function creditService(
  db: Database,
  billing: ReturnType<typeof invoiceService>,
  business: (businessId: string) => Promise<{ departed: boolean; extensions: number }>,
) {
  async function topUp(businessId: string, prepaid: Prepaid, extensions: number) {
    const threshold = new Decimal(prepaid.topUpBelow).times("100");
    await db.transaction(async (tx) => {
      const [account] = await tx
        .select()
        .from(accounts)
        .where(eq(accounts.businessId, businessId))
        .for("update");
      if (!account || new Decimal(account.creditCents).gte(threshold)) return;
      // At most one top-up is outstanding; the account lock serializes this check.
      const [open] = await tx
        .select({ id: invoices.id })
        .from(invoices)
        .where(openTopUp(businessId))
        .limit(1);
      if (open) return;
      const id = randomUUID();
      const amountCents = topUpCents(prepaid, extensions);
      await billing.finalize(tx, {
        kind: "top_up",
        businessId,
        requestId: id,
        items: [
          {
            description: `Prepaid usage credit for ${extensions} extension${extensions === 1 ? "" : "s"}`,
            amountCents,
            sourceRef: null,
          },
        ],
      });
      const [invoice] = await tx
        .update(invoices)
        .set({ creditCents: amountCents })
        .where(eq(invoices.id, id))
        .returning();
      if (!invoice) throw new Error("Top-up invoice was not stored");
      // Collected and retried like a renewal; it is past due 24 hours after it was issued.
      await tx.insert(billingCycles).values({
        id,
        businessId,
        periodStart: invoice.createdAt,
        periodEnd: invoice.periodEnd,
        invoiceId: id,
      });
    });
  }

  return {
    async recover() {
      const { prepaid } = (await currentPrices(db)).prices;
      if (!prepaid) return;
      const due = await db
        .select({ businessId: accounts.businessId })
        .from(accounts)
        .where(
          and(
            eq(accounts.status, "active"),
            lt(accounts.creditCents, new Decimal(prepaid.topUpBelow).times("100").toString()),
            exists(
              db
                .select({ id: subscriptionItems.id })
                .from(subscriptionItems)
                .where(
                  and(
                    eq(subscriptionItems.businessId, accounts.businessId),
                    eq(subscriptionItems.product, "plan"),
                    isNull(subscriptionItems.retiredAt),
                  ),
                ),
            ),
            notExists(
              db.select({ id: invoices.id }).from(invoices).where(openTopUp(accounts.businessId)),
            ),
          ),
        )
        .orderBy(asc(accounts.creditCents))
        .limit(100);
      for (const { businessId } of due) {
        try {
          const { departed, extensions } = await business(businessId);
          if (!departed) await topUp(businessId, prepaid, extensions);
        } catch (error) {
          logger.error({ err: error, businessId }, "Prepaid top-up failed");
        }
      }
    },
  };
}

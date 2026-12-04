import { and, asc, eq, gt, isNull, lte } from "drizzle-orm";
import { ORPCError } from "@orpc/server";
import { Temporal } from "temporal-polyfill";
import { type PurchaseSubscriptionInput, type SubscriptionView } from "@pbx/contracts/api";
import { Decimal } from "./decimal.ts";
import { numberProduct, subscriptionDescriptions, subscriptionPrice } from "./catalog.ts";
import { currentPrices } from "./prices.ts";
import { pastDueGrace, periodContaining, proratedCents } from "./period.ts";
import { coveredBy, settledAccount } from "./account.ts";
import type { invoiceService } from "./invoices.ts";
import {
  accounts,
  invoices,
  subscriptionItems,
  subscriptionPeriods,
  currentSubscriptions,
  type Database,
  type Transaction,
} from "./schema.ts";
import { logger } from "@pbx/runtime/log";

type Item = typeof subscriptionItems.$inferSelect;
type Invoice = typeof invoices.$inferSelect;

export async function cancelSubscriptions(tx: Transaction, businessId: string) {
  await tx.select().from(accounts).where(eq(accounts.businessId, businessId)).for("update");
  await tx
    .update(subscriptionItems)
    .set({ renew: false })
    .where(and(eq(subscriptionItems.businessId, businessId), isNull(subscriptionItems.retiredAt)));
}

/**
 * Handles a departure event. A failed PBX lookup skips the event instead of failing the consumer,
 * which would exit the process: the period close asks PBX again before it renews anything.
 */
export async function cancelIfDeparted(
  tx: Transaction,
  businessId: string,
  hasDeparted: (businessId: string) => Promise<boolean>,
) {
  let departed: boolean;
  try {
    departed = await hasDeparted(businessId);
  } catch (error) {
    logger.warn({ err: error, businessId }, "departure_check_deferred");
    return;
  }
  if (departed) await cancelSubscriptions(tx, businessId);
}

export function renewingSubscriptions(
  rows: { subscription_items: Item; invoices: { status: string } }[],
) {
  const planRenews = rows.some(
    ({ subscription_items: item, invoices: invoice }) =>
      item.product === "plan" && item.renew && coveredBy(invoice.status),
  );
  return rows
    .filter(
      ({ subscription_items: item, invoices: invoice }) =>
        planRenews &&
        item.renew &&
        coveredBy(invoice.status) &&
        (!numberProduct(item.product) || item.numberFulfilledAt !== null),
    )
    .map((row) => row.subscription_items);
}

async function planRenews(reader: Database | Transaction, businessId: string) {
  const [plan] = await reader
    .select({ renew: subscriptionItems.renew })
    .from(subscriptionItems)
    .where(
      and(
        eq(subscriptionItems.businessId, businessId),
        eq(subscriptionItems.product, "plan"),
        isNull(subscriptionItems.retiredAt),
      ),
    );
  return plan?.renew ?? false;
}

export async function subscriptionEntitlements(
  db: Database | Transaction,
  businessId: string,
  at = new Date(),
) {
  const rows = await currentSubscriptions(db).where(
    and(
      eq(subscriptionItems.businessId, businessId),
      isNull(subscriptionItems.retiredAt),
      lte(subscriptionItems.effectiveAt, at),
      gt(subscriptionItems.periodEnd, new Date(at.getTime() - pastDueGrace)),
    ),
  );
  const covered = rows
    .filter(({ subscription_items: item, invoices: invoice }) =>
      item.periodEnd > at
        ? coveredBy(invoice.status) || (invoice.kind === "renewal" && invoice.status === "open")
        : item.renew && coveredBy(invoice.status),
    )
    .map((row) => row.subscription_items);
  const plan = covered.find((item) => item.product === "plan");
  return {
    extensionLimit: plan
      ? (plan.includedExtensions ?? 0) +
        covered.reduce(
          (total, item) => total + (item.product === "extension" ? item.quantity : 0),
          0,
        )
      : 0,
    internationalCalling:
      !!plan && covered.some((item) => item.product === "international_calling"),
    callRecording: !!plan && covered.some((item) => item.product === "call_recording"),
  };
}

export function subscriptionQuote(
  unitPrice: string,
  quantity: number,
  signedUpAt: string,
  timezone: string,
  at: string,
) {
  const from = Temporal.Instant.from(at);
  const period = periodContaining(Temporal.Instant.from(signedUpAt), timezone, from);
  return {
    unitPrice,
    amountCents: proratedCents(
      new Decimal(unitPrice).times(String(quantity)).toString(),
      from,
      period,
    ),
    periodStart: new Date(period.start.toString()),
    periodEnd: new Date(period.end.toString()),
  };
}

function resourceOf(input: PurchaseSubscriptionInput) {
  if (numberProduct(input.product)) return input.resourceRef!;
  return input.product === "extension" ? input.requestId : input.product;
}

function view(item: Item, invoice: Invoice, planRenews: boolean): SubscriptionView {
  const ended = item.retiredAt !== null || item.periodEnd.getTime() <= Date.now();
  const status = ended
    ? "ended"
    : invoice.status === "open"
      ? "pending_payment"
      : item.renew && planRenews
        ? "active"
        : "cancel_scheduled";
  return {
    id: item.id,
    product: item.product,
    quantity: item.quantity,
    unitPrice: item.unitPrice,
    resourceRef: item.resourceRef,
    status,
    invoiceId: invoice.id,
    invoiceStatus: invoice.status,
    effectiveAt: item.effectiveAt.toISOString(),
    periodStart: item.periodStart.toISOString(),
    periodEnd: item.periodEnd.toISOString(),
    renew: item.renew,
    includedExtensions: item.includedExtensions,
    includedUsMinutes: item.includedUsMinutes,
  };
}

export function subscriptionService(
  db: Database,
  billingInvoices: ReturnType<typeof invoiceService>,
) {
  async function get(businessId: string, id: string) {
    const [row] = await currentSubscriptions(db).where(
      and(eq(subscriptionItems.businessId, businessId), eq(subscriptionItems.id, id)),
    );
    if (!row) throw new ORPCError("NOT_FOUND", { message: "Subscription not found" });
    return view(row.subscription_items, row.invoices, await planRenews(db, businessId));
  }

  /**
   * Rejects a purchase that the account cannot make at `at`. Returns "purchased" when this request
   * ID already bought exactly this input, so a replay succeeds without buying again.
   */
  async function eligible(
    reader: Database | Transaction,
    input: PurchaseSubscriptionInput,
    account: ReturnType<typeof settledAccount>,
    at: Date,
  ): Promise<"purchased" | undefined> {
    const resourceRef = resourceOf(input);
    const [existing] = await reader
      .select()
      .from(subscriptionItems)
      .where(eq(subscriptionItems.id, input.requestId));
    if (existing) {
      if (
        existing.businessId !== input.businessId ||
        existing.product !== input.product ||
        existing.quantity !== input.quantity ||
        existing.resourceRef !== resourceRef
      )
        throw new ORPCError("CONFLICT", { message: "Purchase request ID has different input" });
      return "purchased";
    }
    if (account.nextBillingAt && account.nextBillingAt.getTime() <= at.getTime())
      throw new ORPCError("SERVICE_UNAVAILABLE", {
        message: "Billing period renewal is pending; retry shortly",
      });
    if (account.status === "past_due") {
      const [debt] = await reader
        .select({ id: invoices.id })
        .from(invoices)
        .where(
          and(
            eq(invoices.businessId, input.businessId),
            eq(invoices.kind, "renewal"),
            eq(invoices.status, "open"),
          ),
        )
        .limit(1);
      if (input.product !== "plan" || debt)
        throw new ORPCError("CONFLICT", { message: "Pay overdue invoices before purchasing" });
    }
    const live = (
      await currentSubscriptions(reader).where(
        and(
          eq(subscriptionItems.businessId, input.businessId),
          isNull(subscriptionItems.retiredAt),
        ),
      )
    ).filter((row) => row.subscription_items.periodEnd > at);
    if (
      live.some(
        (row) =>
          row.subscription_items.product === input.product &&
          row.subscription_items.resourceRef === resourceRef,
      )
    )
      throw new ORPCError("CONFLICT", {
        message: "This product or resource already has a subscription",
      });
    if (
      input.product !== "plan" &&
      !live.some(
        (row) =>
          row.subscription_items.product === "plan" &&
          row.subscription_items.renew &&
          row.invoices.status !== "open",
      )
    )
      throw new ORPCError("CONFLICT", { message: "An active renewing base plan is required" });
    return undefined;
  }

  async function purchase(
    input: PurchaseSubscriptionInput,
    options: { authenticate?: boolean } = {},
  ) {
    const resourceRef = resourceOf(input);
    await db.transaction(async (tx) => {
      const [stored] = await tx
        .select()
        .from(accounts)
        .where(eq(accounts.businessId, input.businessId))
        .for("update");
      if (!stored) throw new ORPCError("NOT_FOUND", { message: "Billing account not provisioned" });
      const account = settledAccount(stored);
      const at = new Date();
      if (await eligible(tx, input, account, at)) return;
      await tx
        .update(subscriptionItems)
        .set({ retiredAt: at })
        .where(
          and(
            eq(subscriptionItems.businessId, input.businessId),
            isNull(subscriptionItems.retiredAt),
            lte(subscriptionItems.periodEnd, at),
          ),
        );
      const { prices, regularPrices } = await currentPrices(tx, at);
      const quote = subscriptionQuote(
        subscriptionPrice(prices, input.product),
        input.quantity,
        account.signedUpAt.toISOString(),
        account.timezone,
        at.toISOString(),
      );
      await billingInvoices.finalize(tx, {
        kind: "purchase",
        periodStart: quote.periodStart.toISOString(),
        periodEnd: quote.periodEnd.toISOString(),
        businessId: input.businessId,
        requestId: input.requestId,
        items: [
          {
            description: `${subscriptionDescriptions[input.product]} (${input.quantity}) through ${quote.periodEnd.toISOString()}`,
            amountCents: quote.amountCents,
            sourceRef: input.requestId,
          },
        ],
      });
      await tx.insert(subscriptionItems).values({
        id: input.requestId,
        businessId: input.businessId,
        product: input.product,
        resourceRef,
        quantity: input.quantity,
        unitPrice: subscriptionPrice(regularPrices, input.product),
        initialInvoiceId: input.requestId,
        effectiveAt: at,
        periodStart: quote.periodStart,
        periodEnd: quote.periodEnd,
        includedExtensions: input.product === "plan" ? prices.plan.includedExtensions : null,
        includedUsMinutes: input.product === "plan" ? prices.plan.includedUsMinutes : null,
      });
      await tx.insert(subscriptionPeriods).values({
        subscriptionId: input.requestId,
        periodStart: quote.periodStart,
        periodEnd: quote.periodEnd,
        invoiceId: input.requestId,
      });
      if (!account.nextBillingAt)
        await tx
          .update(accounts)
          .set({ nextBillingAt: quote.periodEnd })
          .where(eq(accounts.businessId, input.businessId));
    });
    const billing = await billingInvoices.collect(input.businessId, input.requestId, options);
    return { subscription: await get(input.businessId, input.requestId), billing };
  }

  async function update(businessId: string, id: string, renew: boolean, providerManaged = false) {
    await db.transaction(async (tx) => {
      await tx.select().from(accounts).where(eq(accounts.businessId, businessId)).for("update");
      const [row] = await currentSubscriptions(tx).where(
        and(eq(subscriptionItems.id, id), eq(subscriptionItems.businessId, businessId)),
      );
      if (!row) throw new ORPCError("NOT_FOUND", { message: "Subscription not found" });
      const item = row.subscription_items;
      if (numberProduct(item.product) && !providerManaged)
        throw new ORPCError("CONFLICT", {
          message: "Manage phone number renewal through provisioning",
        });
      if (
        (renew || !providerManaged) &&
        (item.retiredAt ||
          item.periodEnd.getTime() <= Date.now() ||
          (renew && row.invoices.status === "open"))
      )
        throw new ORPCError("CONFLICT", {
          message: "Only current accepted subscriptions can change renewal",
        });
      if (renew && item.product !== "plan") {
        const [base] = await tx
          .select()
          .from(subscriptionItems)
          .where(
            and(
              eq(subscriptionItems.businessId, businessId),
              eq(subscriptionItems.product, "plan"),
              isNull(subscriptionItems.retiredAt),
            ),
          );
        if (!base?.renew || base.periodEnd.getTime() <= Date.now())
          throw new ORPCError("CONFLICT", { message: "An active renewing base plan is required" });
      }
      await tx.update(subscriptionItems).set({ renew }).where(eq(subscriptionItems.id, id));
    });
    return get(businessId, id);
  }

  return {
    entitlements: (businessId: string) => subscriptionEntitlements(db, businessId),
    activateNumber: async (businessId: string, id: string, number: string) => {
      await db.transaction(async (tx) => {
        await tx.select().from(accounts).where(eq(accounts.businessId, businessId)).for("update");
        const [item] = await tx
          .select()
          .from(subscriptionItems)
          .where(and(eq(subscriptionItems.id, id), eq(subscriptionItems.businessId, businessId)));
        if (!item || !numberProduct(item.product) || item.resourceRef !== number)
          throw new ORPCError("CONFLICT", {
            message: "Number purchase does not match fulfillment",
          });
        if (item.numberFulfilledAt) return;
        if (item.retiredAt || item.periodEnd.getTime() <= Date.now())
          throw new ORPCError("CONFLICT", {
            message: "Number coverage expired before fulfillment",
          });
        await tx
          .update(subscriptionItems)
          .set({ numberFulfilledAt: new Date() })
          .where(eq(subscriptionItems.id, id));
      });
      return get(businessId, id);
    },
    number: async (businessId: string, id: string) => {
      const item = await get(businessId, id);
      if (!numberProduct(item.product))
        throw new ORPCError("CONFLICT", { message: "Subscription is not a phone number" });
      return item;
    },
    check: async (input: PurchaseSubscriptionInput) => {
      const [stored] = await db
        .select()
        .from(accounts)
        .where(eq(accounts.businessId, input.businessId));
      if (!stored) throw new ORPCError("NOT_FOUND", { message: "Billing account not provisioned" });
      await eligible(db, input, settledAccount(stored), new Date());
    },
    get,
    purchase,
    update,
    list: async (businessId: string) => {
      const rows = await currentSubscriptions(db)
        .where(eq(subscriptionItems.businessId, businessId))
        .orderBy(asc(subscriptionItems.effectiveAt), asc(subscriptionItems.id));
      const renews = await planRenews(db, businessId);
      return { items: rows.map((row) => view(row.subscription_items, row.invoices, renews)) };
    },
  };
}

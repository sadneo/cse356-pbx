import { and, asc, eq, isNull, lte, sql } from "drizzle-orm";
import { ORPCError } from "@orpc/server";
import { Temporal } from "temporal-polyfill";
import type { database } from "@pbx/runtime/database";
import {
  publicSubscriptionProducts,
  type PurchaseSubscriptionInput,
  type SubscriptionProduct,
  type SubscriptionView,
} from "@pbx/contracts/api";
import { Decimal } from "./decimal.ts";
import { pricing, subscriptionCatalog } from "./catalog.ts";
import { periodContaining, proratedCents } from "./period.ts";
import type { invoiceService } from "./invoices.ts";
import {
  accounts,
  compensations,
  invoices,
  subscriptionItems,
  subscriptionPeriods,
} from "./schema.ts";

type Database = Awaited<ReturnType<typeof database>>["db"];
type Item = typeof subscriptionItems.$inferSelect;
type Invoice = typeof invoices.$inferSelect;
const numberProduct = (product: SubscriptionProduct) =>
  !publicSubscriptionProducts.some((value) => value === product);

export function subscriptionQuote(
  product: SubscriptionProduct,
  quantity: number,
  signedUpAt: string,
  timezone: string,
  at: string,
) {
  const from = Temporal.Instant.from(at);
  const period = periodContaining(Temporal.Instant.from(signedUpAt), timezone, from);
  const unitPrice = subscriptionCatalog[product].price;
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

function view(item: Item, invoice: Invoice): SubscriptionView {
  const ended = item.retiredAt !== null || item.periodEnd.getTime() <= Date.now();
  const status = ended
    ? "ended"
    : invoice.status === "open"
      ? "pending_payment"
      : item.renew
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
    const [row] = await db
      .select()
      .from(subscriptionItems)
      .leftJoin(
        subscriptionPeriods,
        and(
          eq(subscriptionPeriods.subscriptionId, subscriptionItems.id),
          eq(subscriptionPeriods.periodStart, subscriptionItems.periodStart),
        ),
      )
      .innerJoin(
        invoices,
        sql`${invoices.id} = coalesce(${subscriptionPeriods.invoiceId}, ${subscriptionItems.initialInvoiceId})`,
      )
      .where(and(eq(subscriptionItems.businessId, businessId), eq(subscriptionItems.id, id)));
    if (!row) throw new ORPCError("NOT_FOUND", { message: "Subscription not found" });
    return view(row.subscription_items, row.invoices);
  }

  async function purchase(input: PurchaseSubscriptionInput) {
    const resourceRef = numberProduct(input.product)
      ? input.resourceRef!
      : input.product === "extension"
        ? input.requestId
        : input.product;
    await db.transaction(async (tx) => {
      const [account] = await tx
        .select()
        .from(accounts)
        .where(eq(accounts.businessId, input.businessId))
        .for("update");
      if (!account)
        throw new ORPCError("NOT_FOUND", { message: "Billing account not provisioned" });
      if (account.status === "pending")
        throw new ORPCError("PAYMENT_REQUIRED", {
          status: 402,
          message: "Complete the first payment before purchasing",
        });
      if (!account.signedUpAt)
        throw new ORPCError("CONFLICT", { message: "Billing period anchor unavailable" });
      const [compensated] = await tx
        .select()
        .from(compensations)
        .where(eq(compensations.purchaseId, input.requestId));
      if (compensated)
        throw new ORPCError("CONFLICT", { message: "Number purchase has been canceled" });
      const [existing] = await tx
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
        return;
      }
      if (!account.paymentMethodId)
        throw new ORPCError("BAD_REQUEST", { message: "Register a card before purchasing" });
      if (account.status === "past_due")
        throw new ORPCError("CONFLICT", { message: "Pay overdue invoices before purchasing" });
      if (account.nextBillingAt && account.nextBillingAt.getTime() <= Date.now())
        throw new ORPCError("CONFLICT", {
          message: "Billing period renewal is pending; retry shortly",
        });
      const at = new Date();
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
      const live = await tx
        .select()
        .from(subscriptionItems)
        .leftJoin(
          subscriptionPeriods,
          and(
            eq(subscriptionPeriods.subscriptionId, subscriptionItems.id),
            eq(subscriptionPeriods.periodStart, subscriptionItems.periodStart),
          ),
        )
        .innerJoin(
          invoices,
          sql`${invoices.id} = coalesce(${subscriptionPeriods.invoiceId}, ${subscriptionItems.initialInvoiceId})`,
        )
        .where(
          and(
            eq(subscriptionItems.businessId, input.businessId),
            isNull(subscriptionItems.retiredAt),
          ),
        );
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
      const quote = subscriptionQuote(
        input.product,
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
            description: `${subscriptionCatalog[input.product].description} (${input.quantity}) through ${quote.periodEnd.toISOString()}`,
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
        unitPrice: quote.unitPrice,
        initialInvoiceId: input.requestId,
        effectiveAt: at,
        periodStart: quote.periodStart,
        periodEnd: quote.periodEnd,
        includedExtensions: input.product === "plan" ? pricing.plan.includedExtensions : null,
        includedUsMinutes: input.product === "plan" ? pricing.plan.includedUsMinutes : null,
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
    const billing = await billingInvoices.collect(input.businessId, input.requestId);
    return { subscription: await get(input.businessId, input.requestId), billing };
  }

  async function update(businessId: string, id: string, renew: boolean, providerManaged = false) {
    await db.transaction(async (tx) => {
      await tx.select().from(accounts).where(eq(accounts.businessId, businessId)).for("update");
      const [row] = await tx
        .select()
        .from(subscriptionItems)
        .leftJoin(
          subscriptionPeriods,
          and(
            eq(subscriptionPeriods.subscriptionId, subscriptionItems.id),
            eq(subscriptionPeriods.periodStart, subscriptionItems.periodStart),
          ),
        )
        .innerJoin(
          invoices,
          sql`${invoices.id} = coalesce(${subscriptionPeriods.invoiceId}, ${subscriptionItems.initialInvoiceId})`,
        )
        .where(and(eq(subscriptionItems.id, id), eq(subscriptionItems.businessId, businessId)));
      if (!row) throw new ORPCError("NOT_FOUND", { message: "Subscription not found" });
      const item = row.subscription_items;
      if (numberProduct(item.product) && !providerManaged)
        throw new ORPCError("CONFLICT", {
          message: "Manage phone number renewal through provisioning",
        });
      if (
        (renew || !providerManaged) &&
        (item.retiredAt || item.periodEnd.getTime() <= Date.now() || row.invoices.status === "open")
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
      await tx
        .update(subscriptionItems)
        .set({ renew })
        .where(
          item.product === "plan" && !renew
            ? and(eq(subscriptionItems.businessId, businessId), isNull(subscriptionItems.retiredAt))
            : eq(subscriptionItems.id, id),
        );
    });
    return get(businessId, id);
  }

  return {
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
    resume: async (businessId: string, purchaseId: string) => {
      const item = await get(businessId, purchaseId);
      const billing = await billingInvoices.collect(businessId, item.invoiceId, false);
      return { subscription: await get(businessId, purchaseId), billing };
    },
    get,
    purchase,
    update,
    list: async (businessId: string) => {
      const rows = await db
        .select()
        .from(subscriptionItems)
        .leftJoin(
          subscriptionPeriods,
          and(
            eq(subscriptionPeriods.subscriptionId, subscriptionItems.id),
            eq(subscriptionPeriods.periodStart, subscriptionItems.periodStart),
          ),
        )
        .innerJoin(
          invoices,
          sql`${invoices.id} = coalesce(${subscriptionPeriods.invoiceId}, ${subscriptionItems.initialInvoiceId})`,
        )
        .where(eq(subscriptionItems.businessId, businessId))
        .orderBy(asc(subscriptionItems.effectiveAt), asc(subscriptionItems.id));
      return { items: rows.map((row) => view(row.subscription_items, row.invoices)) };
    },
  };
}

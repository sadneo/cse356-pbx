import { and, eq, sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  boolean,
  check,
  index,
  integer,
  jsonb,
  numeric,
  pgSchema,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import type { Database, Transaction } from "@pbx/runtime/database";
import { messagingTables } from "@pbx/runtime/messaging";
import { defaultSaleWindows } from "./flash-sale.ts";

import type { CallLegEnded } from "@pbx/contracts";
import {
  invoiceStatuses,
  paymentStatuses,
  subscriptionProducts,
  type PriceList,
  type SaleWindows,
} from "@pbx/contracts/api";

export type { Database, Transaction };

const billing = pgSchema("billing");
export const { outbox, inbox } = messagingTables(billing);

export const accountStatus = billing.enum("account_status", ["pending", "active", "past_due"]);
export const invoiceKind = billing.enum("invoice_kind", ["signup", "renewal", "purchase"]);
export const invoiceStatus = billing.enum("invoice_status", invoiceStatuses);

/** Financial account keyed by the external business id from Identity. */
export const accounts = billing.table(
  "accounts",
  {
    businessId: uuid("business_id").primaryKey(),
    status: accountStatus("status").notNull(),
    timezone: text("timezone").notNull(),
    gatewayCustomerId: text("gateway_customer_id").unique(),
    customerCreateStartedAt: timestamp("customer_create_started_at", { withTimezone: true }),
    setupIntentId: text("setup_intent_id").unique(),
    setupIntentAt: timestamp("setup_intent_at", { withTimezone: true }),
    paymentMethodId: text("payment_method_id"),
    paidThrough: timestamp("paid_through", { withTimezone: true }),
    nextCheckAt: timestamp("next_check_at", { withTimezone: true }),
    signedUpAt: timestamp("signed_up_at", { withTimezone: true }),
    nextBillingAt: timestamp("next_billing_at", { withTimezone: true }),
    pastDueAt: timestamp("past_due_at", { withTimezone: true }),
    policyPublished: boolean("policy_published").notNull().default(false),
    // Last published call-recording entitlement.
    recording: boolean("recording").notNull().default(false),
    // Last published international-calling entitlement.
    international: boolean("international").notNull().default(false),
    revision: integer("revision").notNull().default(1),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("accounts_next_billing_idx")
      .on(table.nextBillingAt)
      .where(sql`${table.nextBillingAt} IS NOT NULL`),
    index("accounts_next_check_idx")
      .on(table.nextCheckAt)
      .where(sql`${table.nextCheckAt} IS NOT NULL`),
  ],
);

/** Append-only; the highest version is live. */
export const priceLists = billing.table("price_lists", {
  version: integer("version").primaryKey(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  createdBy: text("created_by").notNull(),
  prices: jsonb("prices").$type<PriceList>().notNull(),
  flashSaleEnabled: boolean("flash_sale_enabled").notNull().default(false),
  flashSaleWindows: jsonb("flash_sale_windows")
    .$type<SaleWindows>()
    .notNull()
    .default(defaultSaleWindows),
});

export const invoices = billing.table(
  "invoices",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    businessId: uuid("business_id")
      .notNull()
      .references(() => accounts.businessId),
    kind: invoiceKind("kind").notNull(),
    periodStart: timestamp("period_start", { withTimezone: true }).notNull(),
    periodEnd: timestamp("period_end", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    totalCents: integer("total_cents").notNull(),
    requestHash: text("request_hash"),
    exactAmountCents: numeric("exact_amount_cents").notNull().default("0"),
    creditedAmountCents: numeric("credited_amount_cents").notNull().default("0"),
    collectionBlocked: boolean("collection_blocked").notNull().default(false),
    carriedToInvoiceId: uuid("carried_to_invoice_id"),
    status: invoiceStatus("status").notNull(),
    gatewayCustomerId: text("gateway_customer_id").notNull(),
    setupIntentId: text("setup_intent_id").notNull(),
    paymentMethodId: text("payment_method_id").notNull(),
    paymentIntentId: text("payment_intent_id").unique(),
    paymentCreateStartedAt: timestamp("payment_create_started_at", { withTimezone: true }),
    paidAt: timestamp("paid_at", { withTimezone: true }),
    // Signup invoices only: the price list the plan subscription is created from on payment.
    priceListVersion: integer("price_list_version").references(() => priceLists.version),
  },
  (table) => [
    uniqueIndex("invoices_signup_unique")
      .on(table.businessId)
      .where(sql`${table.kind} = 'signup' AND ${table.status} <> 'void'`),
    uniqueIndex("invoices_renewal_period_unique")
      .on(table.businessId, table.periodStart)
      .where(sql`${table.kind} = 'renewal' AND ${table.status} <> 'void'`),
    index("invoices_open_idx")
      .on(table.createdAt)
      .where(sql`${table.status} = 'open'`),
    check("invoices_period_check", sql`${table.periodEnd} > ${table.periodStart}`),
    check("invoices_total_check", sql`${table.totalCents} >= 0`),
  ],
);

// The invoice writer freezes total_cents = floor(sum(amount_cents)) in the same transaction.
export const invoiceLines = billing.table(
  "invoice_lines",
  {
    invoiceId: uuid("invoice_id")
      .notNull()
      .references(() => invoices.id),
    position: integer("position").notNull(),
    sourceRef: text("source_ref"),
    sourceInvoiceId: uuid("source_invoice_id").references(() => invoices.id),
    description: text("description").notNull(),
    quantity: numeric("quantity").notNull(),
    unitPrice: numeric("unit_price").notNull(),
    amountCents: numeric("amount_cents").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.invoiceId, table.position] }),
    check("invoice_lines_position_check", sql`${table.position} >= 0`),
    check(
      "invoice_lines_quantity_check",
      sql`${table.quantity} >= 0 AND ${table.quantity} < 'Infinity'::numeric`,
    ),
    check(
      "invoice_lines_unit_price_check",
      sql`${table.unitPrice} >= 0 AND ${table.unitPrice} < 'Infinity'::numeric`,
    ),
    check(
      "invoice_lines_amount_check",
      sql`${table.amountCents} >= 0 AND ${table.amountCents} < 'Infinity'::numeric`,
    ),
  ],
);

export const paymentStatus = billing.enum("payment_status", paymentStatuses);
export const paymentAttempts = billing.table(
  "payment_attempts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    invoiceId: uuid("invoice_id")
      .notNull()
      .references(() => invoices.id),
    sequence: integer("sequence").notNull(),
    amountCents: numeric("amount_cents", { precision: 8, scale: 0 }).notNull(),
    status: paymentStatus("status").notNull().default("pending"),
    customerId: text("customer_id").notNull(),
    paymentMethodId: text("payment_method_id").notNull(),
    paymentIntentId: text("payment_intent_id").unique(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    authenticationRequestedAt: timestamp("authentication_requested_at", { withTimezone: true }),
  },
  (table) => [
    unique("payment_attempts_invoice_sequence_unique").on(table.invoiceId, table.sequence),
  ],
);

export const subscriptionProduct = billing.enum("subscription_product", subscriptionProducts);
export const compensationStatus = billing.enum("compensation_status", [
  "pending",
  "completed",
  "needs_review",
]);
export const compensations = billing.table("compensations", {
  purchaseId: uuid("purchase_id").primaryKey(),
  businessId: uuid("business_id")
    .notNull()
    .references(() => accounts.businessId),
  invoiceId: uuid("invoice_id").references(() => invoices.id),
  amountCents: numeric("amount_cents").notNull().default("0"),
  status: compensationStatus("status").notNull().default("pending"),
  refundId: text("refund_id").unique(),
  refundRequestedAt: timestamp("refund_requested_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  completedAt: timestamp("completed_at", { withTimezone: true }),
});
export const subscriptionItems = billing.table(
  "subscription_items",
  {
    id: uuid("id").primaryKey(),
    businessId: uuid("business_id")
      .notNull()
      .references(() => accounts.businessId),
    product: subscriptionProduct("product").notNull(),
    resourceRef: text("resource_ref").notNull(),
    numberFulfilledAt: timestamp("number_fulfilled_at", { withTimezone: true }),
    quantity: integer("quantity").notNull(),
    unitPrice: numeric("unit_price").notNull(),
    initialInvoiceId: uuid("initial_invoice_id")
      .notNull()
      .unique()
      .references(() => invoices.id),
    effectiveAt: timestamp("effective_at", { withTimezone: true }).notNull(),
    periodStart: timestamp("period_start", { withTimezone: true }).notNull(),
    periodEnd: timestamp("period_end", { withTimezone: true }).notNull(),
    renew: boolean("renew").notNull().default(true),
    retiredAt: timestamp("retired_at", { withTimezone: true }),
    includedExtensions: integer("included_extensions"),
    includedUsMinutes: integer("included_us_minutes"),
  },
  (table) => [
    uniqueIndex("subscription_items_live_resource_unique")
      .on(table.businessId, table.product, table.resourceRef)
      .where(sql`${table.retiredAt} IS NULL`),
  ],
);

export const subscriptionPeriods = billing.table(
  "subscription_periods",
  {
    subscriptionId: uuid("subscription_id")
      .notNull()
      .references(() => subscriptionItems.id),
    periodStart: timestamp("period_start", { withTimezone: true }).notNull(),
    periodEnd: timestamp("period_end", { withTimezone: true }).notNull(),
    invoiceId: uuid("invoice_id")
      .notNull()
      .references(() => invoices.id),
  },
  (table) => [primaryKey({ columns: [table.subscriptionId, table.periodStart] })],
);

export const billingCycles = billing.table(
  "billing_cycles",
  {
    id: uuid("id").primaryKey(),
    businessId: uuid("business_id")
      .notNull()
      .references(() => accounts.businessId),
    periodStart: timestamp("period_start", { withTimezone: true }).notNull(),
    periodEnd: timestamp("period_end", { withTimezone: true }).notNull(),
    invoiceId: uuid("invoice_id")
      .notNull()
      .unique()
      .references(() => invoices.id),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }).defaultNow(),
  },
  (table) => [
    unique("billing_cycles_business_period_unique").on(table.businessId, table.periodStart),
    index("billing_cycles_retry_idx").on(table.nextAttemptAt),
  ],
);

/** Completed call legs and, once rated, their usage charge. */
export const usageLegs = billing.table(
  "usage_legs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    businessId: uuid("business_id").notNull(),
    sessionId: uuid("session_id").notNull(),
    source: text("source").notNull(),
    sourceLegId: text("source_leg_id").notNull(),
    direction: text("direction").notNull(),
    caller: text("caller"),
    callee: text("callee").notNull(),
    did: text("did"),
    external: boolean("external").notNull(),
    vendor: text("vendor"),
    startedAt: timestamp("started_at", { withTimezone: true }),
    answeredAt: timestamp("answered_at", { withTimezone: true }),
    endedAt: timestamp("ended_at", { withTimezone: true }).notNull(),
    answeredSeconds: integer("answered_seconds").notNull(),
    outcome: text("outcome").notNull(),
    payload: jsonb("payload").$type<CallLegEnded>(),
    ratingStatus: text("rating_status").notNull().default("pending"),
    ratingError: text("rating_error"),
    nextRatingAt: timestamp("next_rating_at", { withTimezone: true }).notNull().defaultNow(),
    receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
    // The charge columns are set together when the leg is rated.
    periodStart: timestamp("period_start", { withTimezone: true }),
    periodEnd: timestamp("period_end", { withTimezone: true }),
    kind: text("kind").$type<"free" | "us" | "intl" | "toll_free_in">(),
    billableSeconds: integer("billable_seconds"),
    includedSeconds: integer("included_seconds"),
    chargedSeconds: integer("charged_seconds"),
    customerRatePerMinute: numeric("customer_rate_per_minute"),
    vendorRatePerMinute: numeric("vendor_rate_per_minute"),
    costCents: numeric("cost_cents"),
    chargeCents: numeric("charge_cents"),
    invoiceId: uuid("invoice_id").references(() => invoices.id),
    ratedAt: timestamp("rated_at", { withTimezone: true }),
  },
  (table) => [
    unique("usage_leg_source_identity_unique").on(table.source, table.sourceLegId),
    index("usage_legs_business_ended_idx").on(table.businessId, table.endedAt),
    index("usage_legs_pending_idx")
      .on(table.nextRatingAt, table.id)
      .where(sql`${table.ratingStatus} = 'pending'`),
    index("usage_legs_unbilled_idx")
      .on(table.businessId, table.endedAt)
      .where(sql`${table.ratingStatus} = 'rated' AND ${table.invoiceId} IS NULL`),
    check(
      "usage_legs_rated_charge",
      sql`num_nulls(${table.periodStart}, ${table.periodEnd}, ${table.kind}, ${table.billableSeconds}, ${table.includedSeconds}, ${table.chargedSeconds}, ${table.customerRatePerMinute}, ${table.vendorRatePerMinute}, ${table.costCents}, ${table.chargeCents}, ${table.ratedAt}) = CASE WHEN ${table.ratingStatus} = 'rated' THEN 0 ELSE 11 END`,
    ),
  ],
);

/** Narrows columns selected from rated legs; the usage_legs_rated_charge check keeps them set. */
export function rated<T extends object>(row: T) {
  return row as { [K in keyof T]: NonNullable<T[K]> };
}

export const usagePeriods = billing.table(
  "usage_periods",
  {
    businessId: uuid("business_id")
      .notNull()
      .references(() => accounts.businessId),
    periodStart: timestamp("period_start", { withTimezone: true }).notNull(),
    periodEnd: timestamp("period_end", { withTimezone: true }).notNull(),
    planSubscriptionId: uuid("plan_subscription_id").references(() => subscriptionItems.id),
    includedSeconds: integer("included_seconds").notNull().default(0),
    usedSeconds: integer("used_seconds").notNull().default(0),
  },
  (table) => [primaryKey({ columns: [table.businessId, table.periodStart] })],
);

/** Join condition for the invoice that paid a subscription's current period. */
export const isDue = (column: AnyPgColumn) =>
  sql`${column} <= greatest(now(), ${new Date().toISOString()}::timestamptz)`;

export const periodInvoice = sql`${invoices.id} = coalesce(${subscriptionPeriods.invoiceId}, ${subscriptionItems.initialInvoiceId})`;

/** Subscription items joined to their current period and that period's invoice. */
export function currentSubscriptions(reader: Database | Transaction) {
  return reader
    .select()
    .from(subscriptionItems)
    .leftJoin(
      subscriptionPeriods,
      and(
        eq(subscriptionPeriods.subscriptionId, subscriptionItems.id),
        eq(subscriptionPeriods.periodStart, subscriptionItems.periodStart),
      ),
    )
    .innerJoin(invoices, periodInvoice);
}

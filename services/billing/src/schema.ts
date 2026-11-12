import {
  boolean,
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
import { messagingTables } from "@pbx/runtime/messaging";
import { invoiceStatuses, paymentStatuses, subscriptionProducts } from "@pbx/contracts/api";
import { sql } from "drizzle-orm";
import type { CallLegEnded } from "@pbx/contracts";

const billing = pgSchema("billing");
export const { outbox, inbox } = messagingTables(billing);

export const accountStatus = billing.enum("account_status", ["active", "past_due"]);

/** Financial account keyed by the external business id from Identity. */
export const accounts = billing.table("accounts", {
  businessId: uuid("business_id").primaryKey(),
  status: accountStatus("status").notNull().default("active"),
  timezone: text("timezone").notNull(),
  signedUpAt: timestamp("signed_up_at", { withTimezone: true }),
  nextBillingAt: timestamp("next_billing_at", { withTimezone: true }),
  pastDueAt: timestamp("past_due_at", { withTimezone: true }),
  policyPublished: boolean("policy_published").notNull().default(false),
  stripeCustomerId: text("stripe_customer_id").unique(),
  defaultPaymentMethodId: text("default_payment_method_id"),
  revision: integer("revision").notNull().default(1),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const cardSetups = billing.table("card_setups", {
  requestId: uuid("request_id").primaryKey(),
  businessId: uuid("business_id")
    .notNull()
    .references(() => accounts.businessId),
  setupIntentId: text("setup_intent_id").unique(),
  completedAt: timestamp("completed_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const invoiceStatus = billing.enum("invoice_status", invoiceStatuses);
export const paymentStatus = billing.enum("payment_status", paymentStatuses);
export const invoices = billing.table(
  "invoices",
  {
    id: uuid("id").primaryKey(),
    businessId: uuid("business_id")
      .notNull()
      .references(() => accounts.businessId),
    requestHash: text("request_hash").notNull(),
    status: invoiceStatus("status").notNull(),
    exactAmountCents: numeric("exact_amount_cents").notNull(),
    amountCents: numeric("amount_cents", { precision: 8, scale: 0 }).notNull(),
    creditedAmountCents: numeric("credited_amount_cents").notNull().default("0"),
    collectionBlocked: boolean("collection_blocked").notNull().default(false),
    issuedAt: timestamp("issued_at", { withTimezone: true }).notNull().defaultNow(),
    paidAt: timestamp("paid_at", { withTimezone: true }),
    carriedToInvoiceId: uuid("carried_to_invoice_id"),
  },
  (table) => [index("invoices_business_issued_idx").on(table.businessId, table.issuedAt, table.id)],
);

export const invoiceItems = billing.table(
  "invoice_items",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    invoiceId: uuid("invoice_id")
      .notNull()
      .references(() => invoices.id),
    position: integer("position").notNull(),
    description: text("description").notNull(),
    amountCents: numeric("amount_cents").notNull(),
    sourceRef: text("source_ref"),
    sourceInvoiceId: uuid("source_invoice_id").references(() => invoices.id),
  },
  (table) => [unique("invoice_items_position_unique").on(table.invoiceId, table.position)],
);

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
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique("billing_cycles_business_period_unique").on(table.businessId, table.periodStart),
    index("billing_cycles_retry_idx").on(table.nextAttemptAt),
  ],
);

/** Completed call legs retained for durable usage rating. */
export const usageLegs = billing.table(
  "usage_legs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    businessId: uuid("business_id").notNull(),
    sessionId: uuid("session_id").notNull(),
    source: text("source").notNull(),
    sourceLegId: text("source_leg_id").notNull(),
    direction: text("direction").notNull(),
    callee: text("callee").notNull(),
    did: text("did"),
    external: boolean("external").notNull(),
    vendor: text("vendor"),
    answeredAt: timestamp("answered_at", { withTimezone: true }),
    endedAt: timestamp("ended_at", { withTimezone: true }).notNull(),
    answeredSeconds: integer("answered_seconds").notNull(),
    outcome: text("outcome").notNull(),
    payload: jsonb("payload").$type<CallLegEnded>(),
    ratingStatus: text("rating_status").notNull().default("pending"),
    ratingError: text("rating_error"),
    nextRatingAt: timestamp("next_rating_at", { withTimezone: true }).notNull().defaultNow(),
    receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique("usage_leg_source_identity_unique").on(table.source, table.sourceLegId),
    index("usage_legs_business_ended_idx").on(table.businessId, table.endedAt),
    index("usage_legs_rating_idx").on(table.ratingStatus, table.nextRatingAt),
  ],
);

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

export const usageCharges = billing.table(
  "usage_charges",
  {
    id: uuid("id")
      .primaryKey()
      .references(() => usageLegs.id),
    businessId: uuid("business_id")
      .notNull()
      .references(() => accounts.businessId),
    periodStart: timestamp("period_start", { withTimezone: true }).notNull(),
    periodEnd: timestamp("period_end", { withTimezone: true }).notNull(),
    kind: text("kind").$type<"free" | "us" | "intl" | "toll_free_in">().notNull(),
    billableSeconds: integer("billable_seconds").notNull(),
    includedSeconds: integer("included_seconds").notNull(),
    chargedSeconds: integer("charged_seconds").notNull(),
    customerRatePerMinute: numeric("customer_rate_per_minute").notNull(),
    vendorRatePerMinute: numeric("vendor_rate_per_minute").notNull(),
    costCents: numeric("cost_cents").notNull(),
    chargeCents: numeric("charge_cents").notNull(),
    invoiceId: uuid("invoice_id").references(() => invoices.id),
    ratedAt: timestamp("rated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("usage_charges_period_idx").on(table.businessId, table.periodStart)],
);

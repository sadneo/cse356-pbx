import {
  boolean,
  index,
  integer,
  numeric,
  pgEnum,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
} from "drizzle-orm/pg-core";
import { callLogs } from "./calls";
import { plans } from "./catalog";
import { tenants } from "./tenants";

export const invoiceStatus = pgEnum("invoice_status", [
  "draft",
  "open",
  "paid",
  "past_due",
  "void",
]);
export const invoiceLineKind = pgEnum("invoice_line_kind", [
  "plan",
  "extension",
  "number",
  "addon",
  "usage",
  "credit",
]);
export const pstnVendor = pgEnum("pstn_vendor", ["us", "intl"]);

/**
 * One 7-day window per account, aligned to midnight in the account time zone on the signup
 * weekday. Recurring charges for the new window and usage of the ended window share an invoice.
 */
export const billingPeriods = pgTable(
  "billing_periods",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    planId: uuid("plan_id").references(() => plans.id, { onDelete: "set null" }),
    startsAt: timestamp("starts_at", { withTimezone: true }).notNull(),
    endsAt: timestamp("ends_at", { withTimezone: true }).notNull(),
    invoicedAt: timestamp("invoiced_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique("billing_periods_tenant_start_unique").on(table.tenantId, table.startsAt),
    index("billing_periods_tenant_idx").on(table.tenantId, table.endsAt),
  ],
);

export const invoices = pgTable(
  "invoices",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    periodId: uuid("period_id").references(() => billingPeriods.id, { onDelete: "set null" }),
    status: invoiceStatus("status").notNull().default("open"),
    /** Sum of line amounts before any future tax; today this equals totalCents. */
    subtotalCents: integer("subtotal_cents").notNull().default(0),
    totalCents: integer("total_cents").notNull().default(0),
    stripePaymentIntentId: text("stripe_payment_intent_id"),
    attemptCount: integer("attempt_count").notNull().default(0),
    dueAt: timestamp("due_at", { withTimezone: true }),
    paidAt: timestamp("paid_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("invoices_tenant_created_idx").on(table.tenantId, table.createdAt),
    index("invoices_tenant_status_idx").on(table.tenantId, table.status),
  ],
);

export const invoiceLines = pgTable(
  "invoice_lines",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    invoiceId: uuid("invoice_id")
      .notNull()
      .references(() => invoices.id, { onDelete: "cascade" }),
    kind: invoiceLineKind("kind").notNull(),
    description: text("description").notNull(),
    quantity: integer("quantity").notNull().default(1),
    amountCents: integer("amount_cents").notNull(),
    callLogId: uuid("call_log_id").references(() => callLogs.id, { onDelete: "set null" }),
  },
  (table) => [index("invoice_lines_invoice_idx").on(table.invoiceId)],
);

/** Stripe payment methods saved with a SetupIntent. The card number never reaches this table. */
export const paymentMethods = pgTable(
  "payment_methods",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    stripePaymentMethodId: text("stripe_payment_method_id").notNull().unique(),
    brand: text("brand").notNull().default("unknown"),
    last4: text("last4").notNull().default(""),
    isDefault: boolean("is_default").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("payment_methods_tenant_idx").on(table.tenantId)],
);

/**
 * Cached per-minute rates from the US and international PSTN vendors, keyed by destination
 * prefix. Rating picks the longest matching prefix.
 */
export const pstnRates = pgTable(
  "pstn_rates",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    vendor: pstnVendor("vendor").notNull(),
    prefix: text("prefix").notNull(),
    /** Vendor charge per minute of answered time, in USD. */
    ratePerMinute: numeric("rate_per_minute", { precision: 12, scale: 6 }).notNull(),
    fetchedAt: timestamp("fetched_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [unique("pstn_rates_vendor_prefix_unique").on(table.vendor, table.prefix)],
);

export type BillingPeriod = typeof billingPeriods.$inferSelect;
export type Invoice = typeof invoices.$inferSelect;
export type InvoiceLine = typeof invoiceLines.$inferSelect;
export type PaymentMethod = typeof paymentMethods.$inferSelect;
export type PstnRate = typeof pstnRates.$inferSelect;

import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  index,
  integer,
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

const billing = pgSchema("billing");
export const { outbox, inbox } = messagingTables(billing);

export const accountStatus = billing.enum("account_status", ["pending", "active", "past_due"]);
export const invoiceKind = billing.enum("invoice_kind", ["signup", "renewal"]);
export const invoiceStatus = billing.enum("invoice_status", ["open", "paid", "void"]);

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
    revision: integer("revision").notNull().default(1),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("accounts_next_check_idx")
      .on(table.nextCheckAt)
      .where(sql`${table.nextCheckAt} IS NOT NULL`),
  ],
);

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
    status: invoiceStatus("status").notNull(),
    gatewayCustomerId: text("gateway_customer_id").notNull(),
    setupIntentId: text("setup_intent_id").notNull(),
    paymentMethodId: text("payment_method_id").notNull(),
    paymentIntentId: text("payment_intent_id").unique(),
    paymentCreateStartedAt: timestamp("payment_create_started_at", { withTimezone: true }),
    paidAt: timestamp("paid_at", { withTimezone: true }),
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

/** Potentially billable call legs: placed external legs and incoming legs to a DID. */
export const usageLegs = billing.table(
  "usage_legs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    businessId: uuid("business_id").notNull(),
    sessionId: uuid("session_id").notNull(),
    source: text("source").notNull(),
    sourceLegId: text("source_leg_id").notNull(),
    direction: text("direction").notNull(),
    // Historical events cannot be replayed to recover these fields.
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
    receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique("usage_leg_source_identity_unique").on(table.source, table.sourceLegId),
    index("usage_legs_business_ended_idx").on(table.businessId, table.endedAt),
  ],
);

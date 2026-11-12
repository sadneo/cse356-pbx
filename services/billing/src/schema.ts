import {
  boolean,
  index,
  integer,
  pgSchema,
  text,
  timestamp,
  unique,
  uuid,
} from "drizzle-orm/pg-core";
import { messagingTables } from "@pbx/runtime/messaging";

const billing = pgSchema("billing");
export const { outbox, inbox } = messagingTables(billing);

export const accountStatus = billing.enum("account_status", ["active", "past_due"]);

/** Financial account keyed by the external business id from Identity. */
export const accounts = billing.table("accounts", {
  businessId: uuid("business_id").primaryKey(),
  status: accountStatus("status").notNull().default("active"),
  timezone: text("timezone").notNull(),
  signedUpAt: timestamp("signed_up_at", { withTimezone: true }),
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
    callee: text("callee").notNull(),
    did: text("did"),
    external: boolean("external").notNull(),
    vendor: text("vendor"),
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

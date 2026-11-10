import { integer, pgSchema, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { messagingTables } from "@pbx/runtime/messaging";

export const billing = pgSchema("billing");
export const { outbox, inbox } = messagingTables(billing);

export const accountStatus = billing.enum("account_status", ["active", "past_due"]);

/** Financial account keyed by the external business id from Identity. */
export const accounts = billing.table("accounts", {
  businessId: uuid("business_id").primaryKey(),
  status: accountStatus("status").notNull().default("active"),
  timezone: text("timezone").notNull(),
  revision: integer("revision").notNull().default(1),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

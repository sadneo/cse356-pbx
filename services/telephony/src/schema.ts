import {
  boolean,
  index,
  integer,
  jsonb,
  pgSchema,
  text,
  timestamp,
  unique,
  uuid,
} from "drizzle-orm/pg-core";
import { messagingTables } from "@pbx/runtime/messaging";

const telephony = pgSchema("telephony");
export const { outbox, inbox } = messagingTables(telephony);
export const billingAccounts = telephony.table("billing_accounts", {
  businessId: uuid("business_id").primaryKey(),
  status: text("status").$type<"pending" | "active" | "past_due">().notNull(),
  pastDueAt: timestamp("past_due_at", { withTimezone: true }),
  callRecordingThrough: timestamp("call_recording_through", { withTimezone: true }),
  internationalCallingThrough: timestamp("international_calling_through", { withTimezone: true }),
  revision: integer("revision").notNull(),
});

// Consumer-owned projection: never import the PBX module's tables.
export const sipDirectory = telephony.table(
  "sip_directory",
  {
    id: uuid("id").primaryKey(),
    businessId: uuid("business_id").notNull(),
    assignedUserId: uuid("assigned_user_id"),
    number: text("number").notNull(),
    displayName: text("display_name").notNull(),
    sipUsername: text("sip_username").notNull().unique(),
    sipHa1: text("sip_ha1").notNull(),
    enabled: boolean("enabled").notNull(),
    revision: integer("revision").notNull(),
  },
  (table) => [
    unique("directory_business_number_unique").on(table.businessId, table.number),
    index("directory_business_idx").on(table.businessId),
  ],
);

export const cdrReceipts = telephony.table(
  "cdr_receipts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    source: text("source").notNull(),
    sourceLegId: text("source_leg_id").notNull(),
    payload: jsonb("payload").notNull(),
  },
  (table) => [unique("cdr_source_leg_unique").on(table.source, table.sourceLegId)],
);

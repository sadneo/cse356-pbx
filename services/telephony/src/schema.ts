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

// Kamailio inserts one row per finished dialog; Telephony imports and deletes them.
export const kamailioCdrs = telephony.table(
  "kamailio_cdrs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    callId: text("call_id").notNull(),
    fromTag: text("from_tag").notNull(),
    businessId: uuid("business_id").notNull(),
    extensionId: uuid("extension_id"),
    caller: text("caller").notNull(),
    callee: text("callee").notNull(),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
    answeredAt: timestamp("answered_at", { withTimezone: true }),
    endedAt: timestamp("ended_at", { withTimezone: true }).notNull(),
    sipCode: integer("sip_code").notNull(),
  },
  (table) => [unique("kamailio_cdrs_dialog_unique").on(table.callId, table.fromTag)],
);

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

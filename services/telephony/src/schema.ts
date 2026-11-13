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
import type { CallFeatureSnapshot } from "@pbx/contracts";
import { messagingTables } from "@pbx/runtime/messaging";

const telephony = pgSchema("telephony");
export const { outbox, inbox } = messagingTables(telephony);
export const billingAccounts = telephony.table("billing_accounts", {
  businessId: uuid("business_id").primaryKey(),
  status: text("status").$type<"pending" | "active" | "past_due">().notNull(),
  pastDueAt: timestamp("past_due_at", { withTimezone: true }),
  recording: boolean("recording").notNull().default(false),
  international: boolean("international").notNull().default(false),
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
    forwardAlways: text("forward_always"),
    forwardBusy: text("forward_busy"),
    forwardNoAnswer: text("forward_no_answer"),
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

// Consumer-owned projection of PBX ring groups and IVR menus.
export const callFeatures = telephony.table(
  "call_features",
  {
    id: uuid("id").primaryKey(),
    businessId: uuid("business_id").notNull(),
    number: text("number"), // Null for features reached only from other destinations.
    name: text("name").notNull(),
    config: jsonb("config").$type<CallFeatureSnapshot["config"]>().notNull(),
    revision: integer("revision").notNull(),
    // Tombstones keep the deletion revision so older snapshots cannot recreate the feature.
    deleted: boolean("deleted").notNull().default(false),
  },
  (table) => [unique("call_feature_business_number_unique").on(table.businessId, table.number)],
);

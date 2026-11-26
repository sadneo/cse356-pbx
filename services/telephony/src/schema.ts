import {
  boolean,
  index,
  integer,
  jsonb,
  pgSchema,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import type { CallFeatureSnapshot, NumberSnapshot } from "@pbx/contracts";
import { messagingTables } from "@pbx/runtime/messaging";

const telephony = pgSchema("telephony");
export const { outbox, inbox } = messagingTables(telephony);
export const billingAccounts = telephony.table("billing_accounts", {
  businessId: uuid("business_id").primaryKey(),
  status: text("status").$type<"pending" | "active" | "past_due">().notNull(),
  pastDueAt: timestamp("past_due_at", { withTimezone: true }),
  recording: boolean("recording").notNull().default(false),
  international: boolean("international").notNull().default(false),
  // Null until Billing republishes accounts created before snapshots carried it.
  timezone: text("timezone"),
  revision: integer("revision").notNull(),
});

// Consumer-owned projection of PBX's caller blocklists.
export const callerBlocklists = telephony.table("caller_blocklists", {
  businessId: uuid("business_id").primaryKey(),
  numbers: text("numbers").array().notNull(),
  revision: integer("revision").notNull(),
});

// Kamailio inserts one row per finished dialog; Telephony imports and deletes them. The id derives
// from the dialog, so a record that arrives twice (database and spool) imports as one call leg.
export const kamailioCdrs = telephony.table("kamailio_cdrs", {
  id: uuid("id")
    .primaryKey()
    // Version 3 (md5) UUID: the version and variant digits make it a valid RFC 9562 UUID.
    .generatedAlwaysAs(
      sql`overlay(overlay(md5(length(call_id)::text || ':' || call_id || from_tag) placing '3' from 13) placing '8' from 17)::uuid`,
    ),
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
  // Set on PSTN legs: the carrying vendor and the caller ID presented.
  vendor: text("vendor").$type<"us" | "intl">(),
  did: text("did"),
  // A leg FreeSWITCH placed joins its session.
  sessionId: uuid("session_id"),
  // A PSTN call refused before reaching a vendor (billing, add-on, destination, or caller ID).
  blocked: boolean("blocked").notNull().default(false),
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
    simultaneousNumbers: text("simultaneous_numbers").array().notNull().default([]),
    // Tombstones keep the deletion revision; their number is free for a new extension.
    deleted: boolean("deleted").notNull().default(false),
    revision: integer("revision").notNull(),
  },
  (table) => [
    // PBX owns number uniqueness. Projected events can arrive out of order, so a new extension may
    // briefly share its number with an old one whose deletion is still in flight.
    index("directory_business_number_idx")
      .on(table.businessId, table.number)
      .where(sql`NOT ${table.deleted}`),
    index("directory_business_idx").on(table.businessId),
    // Kamailio filters its adapter views (0000_initial.sql) by their varchar columns. These indexes
    // repeat those casts, so a REGISTER or call lookup is an index scan.
    index("directory_kamailio_username_idx")
      .on(sql`(${table.sipUsername}::varchar(64))`)
      .where(sql`${table.enabled}`),
    index("directory_kamailio_dial_idx")
      .on(sql`(${table.businessId}::varchar(36))`, sql`(${table.number}::varchar(8))`)
      .where(sql`${table.enabled}`),
  ],
);

// Consumer-owned projection of PBX ring groups and IVR menus.
export const callFeatures = telephony.table("call_features", {
  id: uuid("id").primaryKey(),
  businessId: uuid("business_id").notNull(),
  name: text("name").notNull(),
  config: jsonb("config").$type<CallFeatureSnapshot["config"]>().notNull(),
  revision: integer("revision").notNull(),
  // Tombstones keep the deletion revision so older snapshots cannot recreate the feature.
  deleted: boolean("deleted").notNull().default(false),
});

// Consumer-owned projection of Provisioning's phone numbers; incoming calls resolve their DID here.
export const numbers = telephony.table(
  "numbers",
  {
    id: uuid("id").primaryKey(),
    businessId: uuid("business_id").notNull(),
    e164: text("e164").notNull(),
    status: text("status").$type<NumberSnapshot["status"]>().notNull(),
    releaseAt: timestamp("release_at", { withTimezone: true }),
    revision: integer("revision").notNull(),
  },
  (table) => [index("numbers_e164_idx").on(table.e164)],
);

// Consumer-owned projection of PBX number routes, keyed by Provisioning's number id.
export const numberRoutes = telephony.table("number_routes", {
  id: uuid("id").primaryKey(),
  businessId: uuid("business_id").notNull(),
  destination: text("destination"),
  revision: integer("revision").notNull(),
});

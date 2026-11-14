import { boolean, index, integer, jsonb, pgSchema, text, unique, uuid } from "drizzle-orm/pg-core";
import type { CallFeatureSnapshot } from "@pbx/contracts";
import { messagingTables } from "@pbx/runtime/messaging";

const pbx = pgSchema("pbx");
export const { outbox, inbox } = messagingTables(pbx);

export const extensions = pbx.table(
  "extensions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    businessId: uuid("business_id").notNull(),
    assignedUserId: uuid("assigned_user_id").unique(),
    number: text("number").notNull(),
    displayName: text("display_name").notNull(),
    sipUsername: text("sip_username").notNull().unique(),
    sipHa1: text("sip_ha1").notNull(),
    enabled: boolean("enabled").notNull().default(true),
    forwardAlways: text("forward_always"),
    forwardBusy: text("forward_busy"),
    forwardNoAnswer: text("forward_no_answer"),
    revision: integer("revision").notNull().default(1),
  },
  (table) => [
    unique("extension_business_number_unique").on(table.businessId, table.number),
    index("extensions_business_idx").on(table.businessId),
  ],
);

export const callFeatures = pbx.table(
  "call_features",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    businessId: uuid("business_id").notNull(),
    name: text("name").notNull(),
    config: jsonb("config").$type<CallFeatureSnapshot["config"]>().notNull(),
    revision: integer("revision").notNull().default(1),
  },
  (table) => [index("call_features_business_idx").on(table.businessId)],
);

// Keyed by Provisioning's number id; ownership is checked there when a route is set.
export const numberRoutes = pbx.table(
  "number_routes",
  {
    id: uuid("id").primaryKey(),
    businessId: uuid("business_id").notNull(),
    destination: text("destination"),
    revision: integer("revision").notNull().default(1),
  },
  (table) => [index("number_routes_business_idx").on(table.businessId)],
);

export const blockedCallers = pbx.table(
  "blocked_callers",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    businessId: uuid("business_id").notNull(),
    number: text("number").notNull(),
    revision: integer("revision").notNull().default(1),
  },
  (table) => [unique("blocked_caller_business_number_unique").on(table.businessId, table.number)],
);

import { boolean, index, integer, pgSchema, text, unique, uuid } from "drizzle-orm/pg-core";
import { messagingTables } from "@pbx/runtime/messaging";

export const pbx = pgSchema("pbx");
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
    revision: integer("revision").notNull().default(1),
  },
  (table) => [
    unique("extension_business_number_unique").on(table.businessId, table.number),
    index("extensions_business_idx").on(table.businessId),
  ],
);

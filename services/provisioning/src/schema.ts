import { sql } from "drizzle-orm";
import { index, pgSchema, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { numberKind as kinds, numberStatus as statuses } from "@pbx/contracts/api";
import { messagingTables } from "@pbx/runtime/messaging";

const provisioning = pgSchema("provisioning");
export const { outbox, inbox } = messagingTables(provisioning);

export const numberKind = provisioning.enum("number_kind", kinds.enum);

export const numberStatus = provisioning.enum("number_status", statuses.enum);

export const numbers = provisioning.table(
  "numbers",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    businessId: uuid("business_id").notNull(),
    e164: text("e164").notNull(),
    kind: numberKind("kind").notNull(),
    status: numberStatus("status").notNull().default("active"),
    didwwDidId: text("didww_did_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("numbers_e164_unreleased_unique")
      .on(table.e164)
      .where(sql`${table.status} <> 'released'`),
    uniqueIndex("numbers_didww_did_unique").on(table.didwwDidId),
    index("numbers_business_idx").on(table.businessId),
  ],
);

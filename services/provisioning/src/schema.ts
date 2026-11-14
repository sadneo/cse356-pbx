import { sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  index,
  integer,
  pgSchema,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import type { database } from "@pbx/runtime/database";
import { event, messagingTables } from "@pbx/runtime/messaging";
import { numberKinds, numberStatuses, numberOrderStatuses } from "@pbx/contracts/api";

export type Database = Awaited<ReturnType<typeof database>>["db"];

const provisioning = pgSchema("provisioning");
export const { outbox, inbox } = messagingTables(provisioning);

export const numberKind = provisioning.enum("number_kind", numberKinds);

export const numberStatus = provisioning.enum("number_status", numberStatuses);
export const numberOrderStatus = provisioning.enum("number_order_status", numberOrderStatuses);

export const numberOrders = provisioning.table(
  "number_orders",
  {
    id: uuid("id").primaryKey(),
    businessId: uuid("business_id").notNull(),
    availableDidId: text("available_did_id").notNull(),
    e164: text("e164").notNull(),
    kind: numberKind("kind").notNull(),
    skuId: text("sku_id").notNull(),
    trunkId: text("trunk_id").notNull(),
    status: numberOrderStatus("status").notNull().default("pending_payment"),
    billingInvoiceId: uuid("billing_invoice_id"),
    coverageEnd: timestamp("coverage_end", { withTimezone: true }),
    didwwOrderId: text("didww_order_id").unique(),
    didwwDidId: text("didww_did_id").unique(),
    lastError: text("last_error"),
    closedAt: timestamp("closed_at", { withTimezone: true }),
    leaseOwner: uuid("lease_owner"),
    leaseUntil: timestamp("lease_until", { withTimezone: true }),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("number_orders_live_number_unique")
      .on(table.e164)
      .where(sql`${table.closedAt} IS NULL`),
    index("number_orders_business_idx").on(table.businessId),
    index("number_orders_recovery_idx").on(table.status, table.nextAttemptAt),
  ],
);

export const numbers = provisioning.table(
  "numbers",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    businessId: uuid("business_id").notNull(),
    e164: text("e164").notNull(),
    kind: numberKind("kind").notNull(),
    status: numberStatus("status").notNull().default("active"),
    // Counts changes to the published snapshot (status, release time).
    revision: integer("revision").notNull().default(1),
    didwwDidId: text("didww_did_id").notNull(),
    orderId: uuid("order_id")
      .unique()
      .references(() => numberOrders.id),
    coverageEnd: timestamp("coverage_end", { withTimezone: true }),
    releaseAt: timestamp("release_at", { withTimezone: true }),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }).notNull().defaultNow(),
    leaseOwner: uuid("lease_owner"),
    leaseUntil: timestamp("lease_until", { withTimezone: true }),
    lastError: text("last_error"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("numbers_e164_unreleased_unique")
      .on(table.e164)
      .where(sql`${table.status} <> 'released'`),
    uniqueIndex("numbers_didww_did_unique").on(table.didwwDidId),
    index("numbers_business_idx").on(table.businessId),
    index("numbers_lifecycle_idx").on(table.status, table.nextAttemptAt),
  ],
);

/** Telephony routes incoming calls from these snapshots; publish one with each revision. */
export const numberEvent = (row: typeof numbers.$inferSelect) =>
  event("number.upserted", row.id, row.revision, {
    id: row.id,
    businessId: row.businessId,
    number: row.e164,
    status: row.status,
    releaseAt: row.releaseAt?.toISOString() ?? null,
    revision: row.revision,
  });

export const isDue = (column: AnyPgColumn) =>
  sql`${column} <= greatest(now(), ${new Date().toISOString()}::timestamptz)`;

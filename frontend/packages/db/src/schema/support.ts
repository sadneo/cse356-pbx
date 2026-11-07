import { index, pgEnum, pgTable, text, timestamp, unique, uuid } from "drizzle-orm/pg-core";
import { tenants } from "./tenants";
import { users } from "./users";

export const ticketStatus = pgEnum("ticket_status", ["open", "closed"]);

/**
 * Customer API keys. Only the SHA-256 of the secret is stored; the prefix is shown in the
 * dashboard so an owner can tell keys apart after the secret is gone.
 */
export const apiKeys = pgTable(
  "api_keys",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    tokenHash: text("token_hash").notNull().unique(),
    prefix: text("prefix").notNull(),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("api_keys_tenant_idx").on(table.tenantId)],
);

/** Callers rejected before IVR or ringing. Numbers are stored in E.164. */
export const callerBlocklist = pgTable(
  "caller_blocklist",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    callerE164: text("caller_e164").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique("caller_blocklist_tenant_number_unique").on(table.tenantId, table.callerE164),
    index("caller_blocklist_tenant_idx").on(table.tenantId),
  ],
);

export const tickets = pgTable(
  "tickets",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    openedBy: uuid("opened_by").references(() => users.id, { onDelete: "set null" }),
    subject: text("subject").notNull(),
    description: text("description").notNull(),
    status: ticketStatus("status").notNull().default("open"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    closedAt: timestamp("closed_at", { withTimezone: true }),
  },
  (table) => [
    index("tickets_tenant_created_idx").on(table.tenantId, table.createdAt),
    index("tickets_tenant_status_idx").on(table.tenantId, table.status, table.createdAt),
    index("tickets_status_idx").on(table.status, table.createdAt),
  ],
);

export type ApiKey = typeof apiKeys.$inferSelect;
export type CallerBlocklistEntry = typeof callerBlocklist.$inferSelect;
export type Ticket = typeof tickets.$inferSelect;

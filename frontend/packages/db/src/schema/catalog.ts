import { boolean, integer, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";

/**
 * Recurring plan offered to every account. Amounts are USD cents. Ceilings from the spec are
 * enforced in application code when an operator edits these rows, not by the database.
 */
export const plans = pgTable("plans", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull(),
  /** Charged at the start of each 7-day billing period. */
  feeCents: integer("fee_cents").notNull(),
  includedExtensions: integer("included_extensions").notNull(),
  includedUsMinutes: integer("included_us_minutes").notNull(),
  isDefault: boolean("is_default").notNull().default(false),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * Platform-wide add-on and per-minute prices. One row (`id = default`) is seeded; operators
 * update it rather than inserting more.
 */
export const priceCatalog = pgTable("price_catalog", {
  id: text("id").primaryKey().default("default"),
  extraExtensionCents: integer("extra_extension_cents").notNull(),
  localNumberCents: integer("local_number_cents").notNull(),
  tollFreeNumberCents: integer("toll_free_number_cents").notNull(),
  internationalAddonCents: integer("international_addon_cents").notNull(),
  recordingAddonCents: integer("recording_addon_cents").notNull(),
  usOveragePerMinuteCents: integer("us_overage_per_minute_cents").notNull(),
  incomingTollFreePerMinuteCents: integer("incoming_toll_free_per_minute_cents").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export type Plan = typeof plans.$inferSelect;
export type PriceCatalog = typeof priceCatalog.$inferSelect;

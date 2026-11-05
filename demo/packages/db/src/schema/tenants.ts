import { pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

/**
 * A tenant is one business (pizza shop, clinic, ...). Everything else hangs off a tenant.
 *
 * `sipDomain` doubles as the SIP realm: staff phones register as `<extension>@<sipDomain>` and
 * digest passwords are bound to it, so it must not change after extensions have been created.
 */
export const tenants = pgTable('tenants', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  slug: text('slug').notNull().unique(),
  sipDomain: text('sip_domain').notNull().unique(),
  /** IANA time zone used for opening hours, for example "America/New_York". */
  timezone: text('timezone').notNull().default('UTC'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export type Tenant = typeof tenants.$inferSelect;
export type NewTenant = typeof tenants.$inferInsert;

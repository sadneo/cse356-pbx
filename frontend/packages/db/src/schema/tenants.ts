import { boolean, integer, pgEnum, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { plans } from './catalog';

export const accountStatus = pgEnum('account_status', ['active', 'past_due']);

/**
 * A tenant is one business (pizza shop, clinic, ...). Everything else hangs off a tenant.
 *
 * `sipDomain` doubles as the SIP realm: staff phones register as `<sipUsername>@<sipDomain>` and
 * digest passwords are bound to it, so it must not change after extensions have been created.
 */
export const tenants = pgTable('tenants', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  slug: text('slug').notNull().unique(),
  sipDomain: text('sip_domain').notNull().unique(),
  /** IANA time zone used for opening hours and billing period midnights. Fixed after signup. */
  timezone: text('timezone').notNull().default('UTC'),
  status: accountStatus('status').notNull().default('active'),
  planId: uuid('plan_id').references(() => plans.id, { onDelete: 'restrict' }),
  stripeCustomerId: text('stripe_customer_id'),
  internationalEnabled: boolean('international_enabled').notNull().default(false),
  recordingEnabled: boolean('recording_enabled').notNull().default(false),
  /** Extra extension slots on top of the plan's included count. */
  extraExtensionSlots: integer('extra_extension_slots').notNull().default(0),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export type Tenant = typeof tenants.$inferSelect;
export type NewTenant = typeof tenants.$inferInsert;

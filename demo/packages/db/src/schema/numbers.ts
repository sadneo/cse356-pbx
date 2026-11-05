import { boolean, index, pgTable, text, timestamp, unique, uuid } from 'drizzle-orm/pg-core';
import { ivrFlows } from './ivr';
import { tenants } from './tenants';

/**
 * Business phone numbers (DIDs). A call to `e164` runs the assigned IVR flow.
 * Numbers are globally unique because the carrier delivers calls without any tenant context.
 */
export const phoneNumbers = pgTable(
  'phone_numbers',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    /** Canonical form: "+" followed by digits, see `toE164`. */
    e164: text('e164').notNull().unique(),
    label: text('label').notNull().default(''),
    ivrFlowId: uuid('ivr_flow_id').references(() => ivrFlows.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('phone_numbers_tenant_idx').on(table.tenantId)],
);

/**
 * Staff SIP accounts (desk phones, softphones, browser WebRTC). The row is the source of
 * truth for the `kamailio.subscriber` view, so Kamailio authenticates against it directly.
 * Only digest hashes are stored; the password is shown once when it is created.
 */
export const extensions = pgTable(
  'extensions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    /** Dialed number and SIP username, for example "101". */
    number: text('number').notNull(),
    displayName: text('display_name').notNull(),
    /** md5(username:realm:password) with realm = tenant SIP domain. */
    sipHa1: text('sip_ha1').notNull(),
    /** md5(username@domain:realm:password), used by clients that put the domain in the user. */
    sipHa1b: text('sip_ha1b').notNull(),
    enabled: boolean('enabled').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique('extensions_tenant_number_unique').on(table.tenantId, table.number),
    index('extensions_tenant_idx').on(table.tenantId),
  ],
);

export type PhoneNumber = typeof phoneNumbers.$inferSelect;
export type Extension = typeof extensions.$inferSelect;

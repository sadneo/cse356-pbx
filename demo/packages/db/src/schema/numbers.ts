import {
  boolean,
  index,
  pgEnum,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';
import { ivrFlows } from './ivr';
import { tenants } from './tenants';

export const numberKind = pgEnum('number_kind', ['local', 'toll_free']);
export const numberSource = pgEnum('number_source', ['dev', 'didww']);
export const forwardMode = pgEnum('forward_mode', ['none', 'always', 'busy', 'no_answer']);
export const forwardTargetKind = pgEnum('forward_target_kind', ['extension', 'external']);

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
    kind: numberKind('kind').notNull().default('local'),
    /** `dev` is local seed/SIPp stock; `didww` is a number bought from the course provider. */
    source: numberSource('source').notNull().default('dev'),
    didwwDidId: text('didww_did_id'),
    didwwOrderId: text('didww_order_id'),
    /** Inclusive end of the prepaid period; the number stays live until this instant. */
    paidThrough: timestamp('paid_through', { withTimezone: true }),
    releasedAt: timestamp('released_at', { withTimezone: true }),
    ivrFlowId: uuid('ivr_flow_id').references(() => ivrFlows.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('phone_numbers_tenant_idx').on(table.tenantId)],
);

/**
 * Staff SIP accounts (desk phones, softphones, browser WebRTC). The row is the source of
 * truth for the `kamailio.subscriber` view, so Kamailio authenticates against it directly.
 * Only digest hashes are stored; the password is shown once when it is created.
 *
 * `number` is what colleagues dial (101). `sipUsername` is the REGISTER user and is unique
 * across every account so phones can share one SIP realm on the course host.
 */
export const extensions = pgTable(
  'extensions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    /** Dialed short code inside the account, for example "101". */
    number: text('number').notNull(),
    displayName: text('display_name').notNull(),
    /** Digest username returned by the API. Globally unique. */
    sipUsername: text('sip_username').notNull().unique(),
    /** md5(username:realm:password) with realm = tenant SIP domain. */
    sipHa1: text('sip_ha1').notNull(),
    /** md5(username@domain:realm:password), used by clients that put the domain in the user. */
    sipHa1b: text('sip_ha1b').notNull(),
    voicemailEnabled: boolean('voicemail_enabled').notNull().default(true),
    forwardMode: forwardMode('forward_mode').notNull().default('none'),
    forwardTargetKind: forwardTargetKind('forward_target_kind'),
    /** Extension number or E.164, depending on `forwardTargetKind`. */
    forwardTarget: text('forward_target'),
    enabled: boolean('enabled').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique('extensions_tenant_number_unique').on(table.tenantId, table.number),
    index('extensions_tenant_idx').on(table.tenantId),
  ],
);

/** Extra PSTN numbers that ring together with an extension's registered devices. */
export const extensionRingNumbers = pgTable(
  'extension_ring_numbers',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    extensionId: uuid('extension_id')
      .notNull()
      .references(() => extensions.id, { onDelete: 'cascade' }),
    e164: text('e164').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique('extension_ring_numbers_unique').on(table.extensionId, table.e164),
    index('extension_ring_numbers_extension_idx').on(table.extensionId),
  ],
);

export type PhoneNumber = typeof phoneNumbers.$inferSelect;
export type Extension = typeof extensions.$inferSelect;
export type ExtensionRingNumber = typeof extensionRingNumbers.$inferSelect;

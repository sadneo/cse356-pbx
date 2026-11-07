import { boolean, integer, pgTable, serial, text, timestamp } from 'drizzle-orm/pg-core';

/**
 * FreeSWITCH media servers. Exposed to Kamailio through the `kamailio.dispatcher` and
 * `kamailio.address` views, so adding a row (and running `kamcmd dispatcher.reload`) scales out
 * the media tier without touching Kamailio configuration.
 */
export const freeswitchNodes = pgTable('freeswitch_nodes', {
  id: serial('id').primaryKey(),
  name: text('name').notNull().unique(),
  /** IP address of the node (the permissions module compares IPs, not host names). */
  host: text('host').notNull(),
  port: integer('port').notNull().default(5080),
  /** Dispatcher set id. Set 1 is the IVR media pool. */
  setId: integer('set_id').notNull().default(1),
  /** Relative share of calls (dispatcher weight). */
  weight: integer('weight').notNull().default(50),
  priority: integer('priority').notNull().default(0),
  enabled: boolean('enabled').notNull().default(true),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export type FreeswitchNode = typeof freeswitchNodes.$inferSelect;

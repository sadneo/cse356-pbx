import { index, integer, jsonb, pgTable, text, timestamp, unique, uuid } from 'drizzle-orm/pg-core';
import { tenants } from './tenants';
import { users } from './users';

/** A named call flow of a tenant, for example "Main number". */
export const ivrFlows = pgTable(
  'ivr_flows',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    description: text('description'),
    /** Version number callers currently get. Null means the flow is a draft and is not routable. */
    publishedVersion: integer('published_version'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [unique('ivr_flows_tenant_name_unique').on(table.tenantId, table.name)],
);

/**
 * Immutable snapshots of a flow. Every save creates a new version, so calls already in progress
 * keep running on the exact graph they started with (destinations contain the version id).
 *
 * `definition` is JSON until the IVR package lands; it will then be typed as FlowDefinitionInput.
 */
export const ivrFlowVersions = pgTable(
  'ivr_flow_versions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    flowId: uuid('flow_id')
      .notNull()
      .references(() => ivrFlows.id, { onDelete: 'cascade' }),
    version: integer('version').notNull(),
    definition: jsonb('definition').$type<Record<string, unknown>>().notNull(),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique('ivr_flow_versions_flow_version_unique').on(table.flowId, table.version),
    index('ivr_flow_versions_flow_idx').on(table.flowId),
  ],
);

export type IvrFlow = typeof ivrFlows.$inferSelect;
export type IvrFlowVersion = typeof ivrFlowVersions.$inferSelect;

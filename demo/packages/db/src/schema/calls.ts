import { index, integer, jsonb, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { ivrFlows } from './ivr';
import { tenants } from './tenants';

/**
 * One row per call, written from the FreeSWITCH JSON CDR when the call ends.
 * `tenantId` and `ivrFlowId` come from channel variables set by the dynamic dialplan.
 */
export const callLogs = pgTable(
  'call_logs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'set null' }),
    ivrFlowId: uuid('ivr_flow_id').references(() => ivrFlows.id, { onDelete: 'set null' }),
    /** FreeSWITCH call uuid. Unique so CDR retries are idempotent. */
    callUuid: text('call_uuid').notNull().unique(),
    callerNumber: text('caller_number'),
    calleeNumber: text('callee_number'),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull(),
    answeredAt: timestamp('answered_at', { withTimezone: true }),
    endedAt: timestamp('ended_at', { withTimezone: true }).notNull(),
    durationSec: integer('duration_sec').notNull().default(0),
    billSec: integer('bill_sec').notNull().default(0),
    hangupCause: text('hangup_cause'),
    /** Small subset of the raw CDR kept for troubleshooting. */
    details: jsonb('details').$type<Record<string, unknown>>(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('call_logs_tenant_started_idx').on(table.tenantId, table.startedAt)],
);

export type CallLog = typeof callLogs.$inferSelect;
export type NewCallLog = typeof callLogs.$inferInsert;

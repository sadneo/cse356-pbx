import { index, integer, jsonb, pgEnum, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { ivrFlows } from "./ivr";
import { tenants } from "./tenants";

export const callDirection = pgEnum("call_direction", ["incoming", "outgoing", "internal"]);
export const callOutcome = pgEnum("call_outcome", [
  "answered",
  "busy",
  "no_answer",
  "failed",
  "blocked",
]);
export const callVendor = pgEnum("call_vendor", ["us", "intl"]);

/**
 * One row per call, written from the FreeSWITCH JSON CDR when the call ends.
 * `tenantId` and `ivrFlowId` come from channel variables set by the dynamic dialplan.
 */
export const callLogs = pgTable(
  "call_logs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id").references(() => tenants.id, { onDelete: "set null" }),
    ivrFlowId: uuid("ivr_flow_id").references(() => ivrFlows.id, { onDelete: "set null" }),
    /** FreeSWITCH call uuid. Unique so CDR retries are idempotent. */
    callUuid: text("call_uuid").notNull().unique(),
    direction: callDirection("direction"),
    callerNumber: text("caller_number"),
    calleeNumber: text("callee_number"),
    didNumber: text("did_number"),
    extensionNumber: text("extension_number"),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
    answeredAt: timestamp("answered_at", { withTimezone: true }),
    endedAt: timestamp("ended_at", { withTimezone: true }).notNull(),
    durationSec: integer("duration_sec").notNull().default(0),
    billSec: integer("bill_sec").notNull().default(0),
    /** Answered time rounded with 30/6 increment; used for customer charges. */
    billableSec: integer("billable_sec").notNull().default(0),
    hangupCause: text("hangup_cause"),
    outcome: callOutcome("outcome"),
    vendor: callVendor("vendor"),
    /** What we pay the PSTN vendor, in USD cents. */
    costCents: integer("cost_cents").notNull().default(0),
    /** What we bill the account, in USD cents. */
    chargeCents: integer("charge_cents").notNull().default(0),
    /** Small subset of the raw CDR kept for troubleshooting. */
    details: jsonb("details").$type<Record<string, unknown>>(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("call_logs_tenant_started_idx").on(table.tenantId, table.startedAt),
    index("call_logs_tenant_direction_idx").on(table.tenantId, table.direction, table.startedAt),
    index("call_logs_tenant_outcome_idx").on(table.tenantId, table.outcome, table.startedAt),
    index("call_logs_tenant_extension_idx").on(
      table.tenantId,
      table.extensionNumber,
      table.startedAt,
    ),
    index("call_logs_caller_idx").on(table.callerNumber),
    index("call_logs_callee_idx").on(table.calleeNumber),
  ],
);

export type CallLog = typeof callLogs.$inferSelect;
export type NewCallLog = typeof callLogs.$inferInsert;

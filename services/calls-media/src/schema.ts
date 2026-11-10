import {
  boolean,
  index,
  integer,
  numeric,
  pgSchema,
  text,
  timestamp,
  unique,
  uuid,
} from "drizzle-orm/pg-core";
import { messagingTables } from "@pbx/runtime/messaging";

export const callsMedia = pgSchema("calls_media");
export const { outbox, inbox } = messagingTables(callsMedia);

export const callSessions = callsMedia.table("call_sessions", {
  id: uuid("id").primaryKey(),
  businessId: uuid("business_id").notNull(),
  startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
  endedAt: timestamp("ended_at", { withTimezone: true }).notNull(),
});

export const callLegs = callsMedia.table(
  "call_legs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    sessionId: uuid("session_id")
      .notNull()
      .references(() => callSessions.id),
    businessId: uuid("business_id").notNull(),
    source: text("source").notNull(),
    sourceLegId: text("source_leg_id").notNull(),
    direction: text("direction").notNull(),
    caller: text("caller").notNull(),
    callee: text("callee").notNull(),
    extensionId: uuid("extension_id"),
    did: text("did"),
    external: boolean("external").notNull(),
    vendor: text("vendor"),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
    answeredAt: timestamp("answered_at", { withTimezone: true }),
    endedAt: timestamp("ended_at", { withTimezone: true }).notNull(),
    answeredSeconds: integer("answered_seconds").notNull(),
    outcome: text("outcome").notNull(),
    // Exact numeric cents, filled in by Billing; null means not rated yet. Per-call amounts are
    // often fractional (30/6 makes 61s bill as 1.1 min, so 1.1 x 6c = 6.6c). Rounding each call
    // to whole cents would accumulate error and, rounding up, exceed the per-minute price
    // ceiling, so only the invoice total is rounded. The driver returns numeric as a string;
    // never convert it with Number() for arithmetic.
    costCents: numeric("cost_cents"),
    chargeCents: numeric("charge_cents"),
  },
  (table) => [
    unique("leg_source_identity_unique").on(table.source, table.sourceLegId),
    index("legs_business_ended_idx").on(table.businessId, table.endedAt.desc(), table.id.desc()),
    index("legs_session_idx").on(table.sessionId),
    index("legs_caller_search_idx").using("gin", table.caller.op("gin_trgm_ops")),
    index("legs_callee_search_idx").using("gin", table.callee.op("gin_trgm_ops")),
  ],
);

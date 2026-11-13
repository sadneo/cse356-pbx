import {
  boolean,
  foreignKey,
  index,
  integer,
  numeric,
  pgSchema,
  primaryKey,
  text,
  timestamp,
  unique,
  uuid,
} from "drizzle-orm/pg-core";
import { messagingTables } from "@pbx/runtime/messaging";
import { sql } from "drizzle-orm";

const callsMedia = pgSchema("calls_media");
export const { outbox, inbox } = messagingTables(callsMedia);

export const audioAssets = callsMedia.table(
  "audio_assets",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    businessId: uuid("business_id").notNull(),
    kind: text("kind", { enum: ["greeting", "recording", "voicemail"] }).notNull(),
    name: text("name"),
    objectKey: text("object_key").notNull().unique(),
    byteSize: integer("byte_size").notNull(),
    durationMs: integer("duration_ms").notNull(),
    sha256: text("sha256").notNull(),
    status: text("status", { enum: ["pending", "ready", "deleted"] }).notNull(),
    createdByUserId: uuid("created_by_user_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("assets_business_kind_created_idx")
      .on(t.businessId, t.kind, t.createdAt.desc(), t.id.desc())
      .where(sql`${t.status} = 'ready'`),
    index("assets_sweep_idx").on(t.status, t.updatedAt),
  ],
);

export const callSessions = callsMedia.table(
  "call_sessions",
  {
    id: uuid("id").notNull(),
    businessId: uuid("business_id").notNull(),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
    endedAt: timestamp("ended_at", { withTimezone: true }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.businessId, table.id] })],
);

export const callLegs = callsMedia.table(
  "call_legs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    sessionId: uuid("session_id").notNull(),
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
    // Fractional cents as an exact decimal string; never convert with Number().
    costCents: numeric("cost_cents"),
    chargeCents: numeric("charge_cents"),
  },
  (table) => [
    unique("leg_source_identity_unique").on(table.source, table.sourceLegId),
    index("legs_business_ended_idx").on(table.businessId, table.endedAt.desc(), table.id.desc()),
    foreignKey({
      columns: [table.businessId, table.sessionId],
      foreignColumns: [callSessions.businessId, callSessions.id],
    }),
    index("legs_session_idx").on(table.businessId, table.sessionId),
    index("legs_caller_search_idx").using("gin", table.caller.op("gin_trgm_ops")),
    index("legs_callee_search_idx").using("gin", table.callee.op("gin_trgm_ops")),
  ],
);

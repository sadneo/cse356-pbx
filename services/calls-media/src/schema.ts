import {
  boolean,
  check,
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

export const voicemailMailboxes = callsMedia.table(
  "voicemail_mailboxes",
  {
    id: uuid("id").primaryKey(),
    businessId: uuid("business_id").notNull(),
    extensionNumber: text("extension_number").notNull(),
    displayName: text("display_name").notNull(),
    assignedUserId: uuid("assigned_user_id"),
    greetingAssetId: uuid("greeting_asset_id"),
    enabled: boolean("enabled").notNull(),
    revision: integer("revision").notNull(),
  },
  (t) => [
    unique("mailboxes_business_id_unique").on(t.businessId, t.id),
    index("mailboxes_business_idx").on(t.businessId),
    foreignKey({
      columns: [t.businessId, t.greetingAssetId],
      foreignColumns: [audioAssets.businessId, audioAssets.id],
    }),
  ],
);

export const voicemailMessages = callsMedia.table(
  "voicemail_messages",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    businessId: uuid("business_id").notNull(),
    mailboxId: uuid("mailbox_id").notNull(),
    assetId: uuid("asset_id").unique(),
    producerMessageId: text("producer_message_id").notNull().unique(),
    uploadSha256: text("upload_sha256").notNull(),
    caller: text("caller").notNull(),
    sessionId: uuid("session_id"),
    receivedAt: timestamp("received_at", { withTimezone: true, mode: "string" }).notNull(),
    folder: text("folder", { enum: ["new", "saved"] })
      .notNull()
      .default("new"),
    heardAt: timestamp("heard_at", { withTimezone: true }),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      columns: [t.businessId, t.mailboxId],
      foreignColumns: [voicemailMailboxes.businessId, voicemailMailboxes.id],
    }),
    foreignKey({
      columns: [t.businessId, t.assetId],
      foreignColumns: [audioAssets.businessId, audioAssets.id],
    }),
    check("voicemail_folder_valid", sql`${t.folder} IN ('new', 'saved')`),
    // Deleted messages keep their row, without audio, so producer retries stay deduplicated.
    check("voicemail_live_asset", sql`${t.deletedAt} IS NOT NULL OR ${t.assetId} IS NOT NULL`),
    // Ascending columns: a backward scan serves the newest-first lists. Drizzle's .desc() builds
    // DESC NULLS LAST, which ORDER BY ... DESC (NULLS FIRST) cannot use.
    index("messages_mailbox_folder_received_idx").on(t.mailboxId, t.folder, t.receivedAt, t.id),
  ],
);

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
    // Recordings arrive as WAV and are re-encoded to Opus at rest (src/transcode.ts). byte_size
    // stays the size of the WAV the API serves.
    codec: text("codec", { enum: ["wav", "opus"] })
      .notNull()
      .default("wav"),
    // An object the transcoder wrote or replaced that is not object_key; it is removed if the
    // transcoder stops before clearing it.
    transcodeKey: text("transcode_key"),
    transcodeStartedAt: timestamp("transcode_started_at", { withTimezone: true }),
    createdByUserId: uuid("created_by_user_id"),
    // Keyset cursor columns use string mode to keep Postgres microsecond precision.
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("assets_business_id_unique").on(t.businessId, t.id),
    // Ascending, like messages_mailbox_folder_received_idx.
    index("assets_business_kind_created_idx")
      .on(t.businessId, t.kind, t.createdAt, t.id)
      .where(sql`${t.status} = 'ready'`),
    index("assets_sweep_idx").on(t.status, t.updatedAt),
    index("assets_transcode_idx")
      .on(t.createdAt)
      .where(
        sql`${t.kind} = 'recording' AND ${t.codec} = 'wav' AND ${t.status} = 'ready' AND ${t.transcodeKey} IS NULL`,
      ),
    index("assets_transcode_lease_idx")
      .on(t.transcodeStartedAt)
      .where(sql`${t.transcodeKey} IS NOT NULL`),
  ],
);

export const callRecordings = callsMedia.table(
  "call_recordings",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    businessId: uuid("business_id").notNull(),
    assetId: uuid("asset_id").unique(),
    sessionId: uuid("session_id").notNull(),
    source: text("source"),
    sourceLegId: text("source_leg_id"),
    producerRecordingId: text("producer_recording_id").notNull().unique(),
    uploadSha256: text("upload_sha256").notNull(),
    startedAt: timestamp("started_at", { withTimezone: true, mode: "string" }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (t) => [
    foreignKey({
      columns: [t.businessId, t.assetId],
      foreignColumns: [audioAssets.businessId, audioAssets.id],
    }),
    check("recordings_live_asset", sql`${t.deletedAt} IS NOT NULL OR ${t.assetId} IS NOT NULL`),
    check(
      "recordings_source_pair",
      sql`(${t.source} IS NULL AND ${t.sourceLegId} IS NULL) OR (${t.source} IS NOT NULL AND ${t.source} IN ('freeswitch', 'kamailio') AND ${t.sourceLegId} IS NOT NULL)`,
    ),
    // Ascending, like messages_mailbox_folder_received_idx.
    index("recordings_business_started_idx")
      .on(t.businessId, t.startedAt, t.id)
      .where(sql`${t.deletedAt} IS NULL`),
    index("recordings_session_idx").on(t.businessId, t.sessionId),
    index("recordings_expiry_idx")
      .on(t.startedAt)
      .where(sql`${t.deletedAt} IS NULL`),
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
    extensionIds: uuid("extension_ids")
      .array()
      .notNull()
      .default(sql`'{}'`),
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
    // Ascending, like messages_mailbox_folder_received_idx.
    index("legs_business_ended_idx").on(table.businessId, table.endedAt, table.id),
    foreignKey({
      columns: [table.businessId, table.sessionId],
      foreignColumns: [callSessions.businessId, callSessions.id],
    }),
    index("legs_session_idx").on(table.businessId, table.sessionId),
    index("legs_caller_search_idx").using("gin", table.caller.op("gin_trgm_ops")),
    index("legs_callee_search_idx").using("gin", table.callee.op("gin_trgm_ops")),
    index("legs_extensions_idx").using("gin", table.extensionIds),
  ],
);

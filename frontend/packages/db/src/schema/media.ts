import {
  bigint,
  boolean,
  index,
  integer,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";
import { extensions } from "./numbers";
import { tenants } from "./tenants";

export const voicemailFolder = pgEnum("voicemail_folder", ["new", "saved"]);

/** Uploaded prompts (greetings, closed messages). Files live in object storage. */
export const audioAssets = pgTable(
  "audio_assets",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    /** S3 object key, always prefixed by the tenant id. */
    objectKey: text("object_key").notNull().unique(),
    contentType: text("content_type").notNull().default("audio/wav"),
    sizeBytes: bigint("size_bytes", { mode: "number" }).notNull(),
    durationMs: integer("duration_ms"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("audio_assets_tenant_idx").on(table.tenantId)],
);

/** Messages left by callers (IVR voicemail node). */
export const voicemails = pgTable(
  "voicemails",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    mailbox: text("mailbox").notNull().default("general"),
    folder: voicemailFolder("folder").notNull().default("new"),
    extensionId: uuid("extension_id").references(() => extensions.id, { onDelete: "set null" }),
    /** FreeSWITCH call uuid; joins to call_logs. */
    callUuid: text("call_uuid").notNull(),
    /** Filled from the CDR, which may arrive after the upload. */
    callerNumber: text("caller_number"),
    objectKey: text("object_key").notNull().unique(),
    sizeBytes: bigint("size_bytes", { mode: "number" }).notNull(),
    durationSec: integer("duration_sec"),
    isRead: boolean("is_read").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("voicemails_tenant_created_idx").on(table.tenantId, table.createdAt),
    index("voicemails_call_uuid_idx").on(table.callUuid),
  ],
);

export type AudioAsset = typeof audioAssets.$inferSelect;
export type Voicemail = typeof voicemails.$inferSelect;

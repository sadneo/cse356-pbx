import { index, integer, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { callLogs } from "./calls";
import { tenants } from "./tenants";

/** WAV recording of an account that bought the recording add-on. Files live in object storage. */
export const callRecordings = pgTable(
  "call_recordings",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    callLogId: uuid("call_log_id").references(() => callLogs.id, { onDelete: "set null" }),
    objectKey: text("object_key").notNull().unique(),
    durationSec: integer("duration_sec"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("call_recordings_tenant_idx").on(table.tenantId, table.createdAt),
    index("call_recordings_call_log_idx").on(table.callLogId),
  ],
);

export type CallRecording = typeof callRecordings.$inferSelect;

import { and, eq, sql } from "drizzle-orm";
import type { Database } from "@pbx/runtime/database";
import { extensions, outbox } from "./schema.ts";

export async function departureStatus(db: Database, businessId: string) {
  const [remaining] = await db
    .select({ id: extensions.id })
    .from(extensions)
    .where(eq(extensions.businessId, businessId))
    .limit(1);
  if (remaining) return { departed: false };
  // A past extension deletion tells a departure apart from a signup with no extensions yet.
  const [deletion] = await db
    .select({ id: outbox.id })
    .from(outbox)
    .where(
      and(
        eq(outbox.type, "extension.upserted"),
        sql`${outbox.payload} ->> 'businessId' = ${businessId}`,
        sql`${outbox.payload} ->> 'deleted' = 'true'`,
      ),
    )
    .limit(1);
  return { departed: Boolean(deletion) };
}

import { and, count, eq, sql } from "drizzle-orm";
import type { Database } from "@pbx/runtime/database";
import { extensions, outbox } from "./schema.ts";

export async function departureStatus(db: Database, businessId: string) {
  const [remaining] = await db
    .select({ count: count() })
    .from(extensions)
    .where(eq(extensions.businessId, businessId));
  if (remaining?.count) return { departed: false, extensions: remaining.count };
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
  return { departed: Boolean(deletion), extensions: 0 };
}

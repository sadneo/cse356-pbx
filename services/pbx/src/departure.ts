import { and, count, eq, gt } from "drizzle-orm";
import { extensionSnapshotSchema } from "@pbx/contracts/api";
import type { Database } from "@pbx/runtime/database";
import { extensions, outbox } from "./schema.ts";

const deletionSchema = extensionSnapshotSchema.pick({ businessId: true, deleted: true });

export async function departureStatus(db: Database, businessId: string) {
  const [remaining] = await db
    .select({ count: count() })
    .from(extensions)
    .where(eq(extensions.businessId, businessId));
  if (remaining?.count) return { departed: false, extensions: remaining.count };
  // Historical deletions distinguish departures from signups that have no extensions yet.
  const changes = await db
    .select({ payload: outbox.payload })
    .from(outbox)
    .where(and(eq(outbox.type, "extension.upserted"), gt(outbox.aggregateVersion, 1)));
  return {
    extensions: 0,
    departed: changes.some(({ payload }) => {
      const snapshot = deletionSchema.safeParse(payload);
      return snapshot.success && snapshot.data.businessId === businessId && snapshot.data.deleted;
    }),
  };
}

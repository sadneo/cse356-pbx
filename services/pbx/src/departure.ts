import { and, eq, gt } from "drizzle-orm";
import { extensionSnapshotSchema } from "@pbx/contracts/api";
import type { Database } from "@pbx/runtime/database";
import { extensions, outbox } from "./schema.ts";

const deletionSchema = extensionSnapshotSchema.pick({ businessId: true, deleted: true });

export async function departureStatus(db: Database, businessId: string) {
  const [remaining] = await db
    .select({ id: extensions.id })
    .from(extensions)
    .where(eq(extensions.businessId, businessId))
    .limit(1);
  if (remaining) return { departed: false };
  // Historical deletions distinguish departures from signups that have no extensions yet.
  const changes = await db
    .select({ payload: outbox.payload })
    .from(outbox)
    .where(and(eq(outbox.type, "extension.upserted"), gt(outbox.aggregateVersion, 1)));
  return {
    departed: changes.some(({ payload }) => {
      const snapshot = deletionSchema.safeParse(payload);
      return snapshot.success && snapshot.data.businessId === businessId && snapshot.data.deleted;
    }),
  };
}

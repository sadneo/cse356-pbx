import { and, eq } from "drizzle-orm";
import { v5 as uuidv5 } from "uuid";
import type { CallLegEnded } from "@pbx/contracts";
import type { Database, Transaction } from "@pbx/runtime/database";
import { event } from "@pbx/runtime/messaging";
import { logger } from "@pbx/runtime/log";
import { kamailioCdrs, outbox, sipDirectory } from "./schema.ts";
import { kamailioLeg } from "./cdr.ts";

// A leg's event id derives from its source identity, so a CDR delivered twice (a FreeSWITCH retry,
// or Kamailio's database and spool) publishes once while its outbox row is kept, and consumers'
// inboxes and source-identity keys drop later copies.
const legNamespace = "a4a75e7d-4fb5-4929-b982-a0d36802624b";
export async function storeLeg(tx: Database | Transaction, leg: CallLegEnded) {
  const stored = await tx
    .insert(outbox)
    .values({
      ...event("call.leg.ended", leg.sessionId, 1, leg),
      id: uuidv5(`${leg.source}:${leg.sourceLegId}`, legNamespace),
    })
    .onConflictDoNothing()
    .returning({ id: outbox.id });
  return stored.length > 0;
}

/**
 * Turns up to 100 of the call records Kamailio stored into leg events. A record that the leg
 * contract rejects, such as one with an empty caller, can never import, so it is logged in full
 * and deleted; the others in the batch still import.
 */
export async function importKamailioCdrs(db: Database) {
  await db.transaction(async (tx) => {
    const rows = await tx
      .select()
      .from(kamailioCdrs)
      .limit(100)
      .for("update", { skipLocked: true });
    for (const row of rows) {
      // A direct call's callee is an extension number of the same business.
      const direct = !row.vendor && !row.blocked;
      const [callee] = direct
        ? await tx
            .select({ id: sipDirectory.id })
            .from(sipDirectory)
            .where(
              and(
                eq(sipDirectory.businessId, row.businessId),
                eq(sipDirectory.number, row.callee),
                eq(sipDirectory.deleted, false),
              ),
            )
        : [];
      let leg: CallLegEnded | undefined;
      try {
        leg = kamailioLeg(row, callee?.id ?? null);
      } catch (error) {
        logger.error({ err: error, record: row }, "Dropping invalid Kamailio call record");
      }
      if (leg) await storeLeg(tx, leg);
      await tx.delete(kamailioCdrs).where(eq(kamailioCdrs.id, row.id));
    }
  });
}

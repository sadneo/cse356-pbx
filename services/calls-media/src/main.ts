import { fileURLToPath } from "node:url";
import { and, asc, desc, eq, gte, ilike, isNull, lte, or, sql as expression } from "drizzle-orm";
import { implement, ORPCError } from "@orpc/server";
import { callLegSchema, callsApi, id } from "@pbx/contracts/api";
import { drizzle } from "drizzle-orm/postgres-js";
import { database, type Sql, type Transaction } from "@pbx/runtime/database";
import { paidActor } from "@pbx/runtime/auth";
import {
  createApp,
  listen,
  mountApi,
  requireInternal,
  type RequestContext,
} from "@pbx/runtime/http";
import { broker, consume } from "@pbx/runtime/messaging";
import { billableSeconds, type CallLegEnded } from "@pbx/contracts";
import { callLegs, callSessions } from "./schema.ts";
import { configureStorage } from "./configure-storage.ts";
import { assetHandlers, registerAssetContent, startSweep } from "./assets.ts";
import { objectStore } from "./storage.ts";
import { recordingHandlers, registerRecordingRoutes, sessionRecordings } from "./recordings.ts";
import { mailboxUpsert, registerVoicemailRoutes, voicemailHandlers } from "./voicemail.ts";

if (process.argv.includes("--configure-storage")) {
  try {
    await configureStorage();
  } catch {
    console.error("garage_configuration_failed");
    process.exit(1);
  }
  process.exit(0);
}

const { sql, db } = await database(
  "calls_media",
  fileURLToPath(new URL("./drizzle", import.meta.url)),
);
const { connection } = await broker();
// drizzle() configures parsers on client.options, which postgres.js transactions lack; share the pool's.
const inTransaction = (tx: Transaction) =>
  drizzle(Object.assign(tx, { options: sql.options }) as unknown as Sql);
async function storeLeg(txDb: ReturnType<typeof inTransaction>, c: CallLegEnded) {
  const startedAt = new Date(c.startedAt),
    endedAt = new Date(c.endedAt);
  await txDb
    .insert(callSessions)
    .values({ id: c.sessionId, businessId: c.businessId, startedAt, endedAt })
    .onConflictDoUpdate({
      target: [callSessions.businessId, callSessions.id],
      set: {
        startedAt: expression`least(${callSessions.startedAt}, excluded.started_at)`,
        endedAt: expression`greatest(${callSessions.endedAt}, excluded.ended_at)`,
      },
    });
  await txDb
    .insert(callLegs)
    .values({
      ...c,
      startedAt,
      answeredAt: c.answeredAt === null ? null : new Date(c.answeredAt),
      endedAt,
    })
    .onConflictDoNothing({ target: [callLegs.source, callLegs.sourceLegId] });
}
await consume(sql, "calls_media", connection, "calls_media.legs", async (tx, message) => {
  if (message.type === "call.leg.ended") await storeLeg(inTransaction(tx), message.payload);
});
await consume(sql, "calls_media", connection, "calls_media.ratings", async (tx, message) => {
  if (message.type !== "call.leg.rated") return;
  const c = message.payload,
    txDb = inTransaction(tx);
  await storeLeg(txDb, c.leg);
  await txDb
    .update(callLegs)
    .set({ costCents: c.costCents, chargeCents: c.chargeCents })
    .where(
      and(
        eq(callLegs.source, c.leg.source),
        eq(callLegs.sourceLegId, c.leg.sourceLegId),
        eq(callLegs.businessId, c.leg.businessId),
        eq(callLegs.sessionId, c.leg.sessionId),
        isNull(callLegs.chargeCents),
      ),
    );
});

const base = implement(callsApi).$context<RequestContext>();
const deps = { sql, db, store: objectStore() };
await consume(sql, "calls_media", connection, "calls_media.extensions", async (tx, message) => {
  if (message.type === "extension.upserted")
    await mailboxUpsert(inTransaction(tx), message.payload);
});
const router = base.router({
  ...voicemailHandlers(deps),
  audioAssets: assetHandlers(deps),
  recordings: recordingHandlers(deps),
  calls: {
    get: base.calls.get.handler(async ({ input, context }) => {
      const who = await paidActor(context.headers);
      const [session] = await db
        .select()
        .from(callSessions)
        .where(
          and(eq(callSessions.businessId, who.businessId), eq(callSessions.id, input.sessionId)),
        );
      if (!session) throw new ORPCError("NOT_FOUND", { message: "Call not found" });
      const legs = await db
        .select()
        .from(callLegs)
        .where(
          and(eq(callLegs.businessId, who.businessId), eq(callLegs.sessionId, input.sessionId)),
        )
        .orderBy(asc(callLegs.startedAt), asc(callLegs.id));
      return {
        id: session.id,
        startedAt: session.startedAt.toISOString(),
        endedAt: session.endedAt.toISOString(),
        legs: legs.map(legItem),
        recordings:
          who.role === "admin"
            ? await sessionRecordings(deps, who.businessId, input.sessionId)
            : [],
      };
    }),
    list: base.calls.list.handler(async ({ input, context }) => {
      const who = await paidActor(context.headers);
      const filters = [eq(callLegs.businessId, who.businessId)];
      if (input.q) {
        const literal = input.q.replace(/[\\%_]/g, "\\$&");
        filters.push(
          or(ilike(callLegs.caller, `%${literal}%`), ilike(callLegs.callee, `%${literal}%`))!,
        );
      }
      if (input.direction) filters.push(eq(callLegs.direction, input.direction));
      if (input.outcome) filters.push(eq(callLegs.outcome, input.outcome));
      if (input.extensionId) filters.push(eq(callLegs.extensionId, input.extensionId));
      if (input.from) filters.push(gte(callLegs.startedAt, new Date(input.from)));
      if (input.to) filters.push(lte(callLegs.startedAt, new Date(input.to)));
      if (input.cursor) {
        try {
          const [date, cursorId] = JSON.parse(Buffer.from(input.cursor, "base64url").toString());
          const timestamp = new Date(date);
          if (!Number.isFinite(timestamp.getTime())) throw new Error();
          filters.push(
            expression`(${callLegs.endedAt}, ${callLegs.id}) < (${timestamp.toISOString()}::timestamptz, ${id.parse(cursorId)}::uuid)`,
          );
        } catch {
          throw new ORPCError("BAD_REQUEST", { message: "Invalid cursor" });
        }
      }
      const rows = await db
        .select()
        .from(callLegs)
        .where(and(...filters))
        .orderBy(desc(callLegs.endedAt), desc(callLegs.id))
        .limit(input.limit + 1);
      const items = rows.slice(0, input.limit).map(legItem);
      const last = items.at(-1);
      const nextCursor =
        rows.length > input.limit && last
          ? Buffer.from(JSON.stringify([last.endedAt, last.id])).toString("base64url")
          : null;
      return { items, nextCursor };
    }),
  },
});

const app = createApp(
  sql,
  {
    "/api/v1/audio-assets": 10 * 1024 * 1024,
    "/internal/recordings": 32 * 1024 * 1024,
    "/internal/voicemail-messages": 16 * 1024 * 1024,
  },
  async (path, headers) => {
    if (path.startsWith("/internal/")) requireInternal(headers);
    else await paidActor(headers);
  },
);
registerAssetContent(app, deps);
registerRecordingRoutes(app, deps);
registerVoicemailRoutes(app, deps);
mountApi(app, router);
startSweep(deps);
listen(app);

function legItem(row: typeof callLegs.$inferSelect) {
  return {
    ...callLegSchema.parse({
      ...row,
      startedAt: row.startedAt.toISOString(),
      answeredAt: row.answeredAt?.toISOString() ?? null,
      endedAt: row.endedAt.toISOString(),
    }),
    id: row.id,
    billableSeconds: billableSeconds(row.answeredSeconds),
    costCents: row.costCents,
    chargeCents: row.chargeCents,
  };
}

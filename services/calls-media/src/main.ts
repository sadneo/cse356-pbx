import { fileURLToPath } from "node:url";
import {
  and,
  arrayContains,
  asc,
  desc,
  eq,
  gte,
  ilike,
  isNull,
  lte,
  or,
  sql as expression,
} from "drizzle-orm";
import { implement, ORPCError } from "@orpc/server";
import { callLegSchema, callsApi, id } from "@pbx/contracts/api";
import { database, type Transaction } from "@pbx/runtime/database";
import { paidActor } from "@pbx/runtime/auth";
import {
  createApp,
  listen,
  mountApi,
  requireInternal,
  type RequestContext,
} from "@pbx/runtime/http";
import { broker, consume, consumeBatch } from "@pbx/runtime/messaging";
import { billableSeconds, mayCharge, type CallLegEnded } from "@pbx/contracts";
import { callLegs, callSessions, inbox } from "./schema.ts";
import { configureStorage } from "./configure-storage.ts";
import { assetHandlers, registerAssetContent, startSweep } from "./assets.ts";
import { objectStore } from "./storage.ts";
import { opusCodec } from "./opus.ts";
import { startTranscoding } from "./transcode.ts";
import { recordingHandlers, registerRecordingRoutes, sessionRecordings } from "./recordings.ts";
import { mailboxUpsert, registerVoicemailRoutes, voicemailHandlers } from "./voicemail.ts";
import { logger } from "@pbx/runtime/log";

if (process.argv.includes("--configure-storage")) {
  try {
    await configureStorage();
  } catch (error) {
    logger.error({ err: error }, "garage_configuration_failed");
    process.exit(1);
  }
  process.exit(0);
}

// Event consumers, recording uploads, and API reads share this pool.
const { sql, db } = await database(
  "calls_media",
  fileURLToPath(new URL("./drizzle", import.meta.url)),
  { max: 20 },
);
const { connection } = await broker();
const legKey = (c: CallLegEnded) => `${c.source}:${c.sourceLegId}`;
async function storeLegs(tx: Transaction, legs: CallLegEnded[]) {
  // One row per session: a statement cannot upsert the same row twice. Sorted keys keep
  // concurrent batches from deadlocking.
  const sessions = new Map<string, typeof callSessions.$inferInsert>();
  for (const c of legs) {
    const key = `${c.businessId}:${c.sessionId}`;
    const startedAt = new Date(c.startedAt),
      endedAt = new Date(c.endedAt);
    const seen = sessions.get(key);
    sessions.set(key, {
      id: c.sessionId,
      businessId: c.businessId,
      startedAt: seen && seen.startedAt < startedAt ? seen.startedAt : startedAt,
      endedAt: seen && seen.endedAt > endedAt ? seen.endedAt : endedAt,
    });
  }
  await tx
    .insert(callSessions)
    .values([...sessions.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, row]) => row))
    .onConflictDoUpdate({
      target: [callSessions.businessId, callSessions.id],
      set: {
        startedAt: expression`least(${callSessions.startedAt}, excluded.started_at)`,
        endedAt: expression`greatest(${callSessions.endedAt}, excluded.ended_at)`,
      },
    });
  await tx
    .insert(callLegs)
    .values(
      legs
        .toSorted((a, b) => legKey(a).localeCompare(legKey(b)))
        .map((c) => ({
          ...c,
          startedAt: new Date(c.startedAt),
          answeredAt: c.answeredAt === null ? null : new Date(c.answeredAt),
          endedAt: new Date(c.endedAt),
          // Billing never rates a leg it cannot charge, so its zero charge is known now.
          ...(mayCharge(c) ? {} : { costCents: "0", chargeCents: "0" }),
        })),
    )
    .onConflictDoNothing({ target: [callLegs.source, callLegs.sourceLegId] });
}
await consumeBatch(db, connection, "calls_media.legs", (tx, legs) => storeLegs(tx, legs));
await consumeBatch(db, connection, "calls_media.ratings", async (tx, ratings) => {
  await storeLegs(
    tx,
    ratings.map((c) => c.leg),
  );
  for (const c of ratings.toSorted((a, b) => legKey(a.leg).localeCompare(legKey(b.leg))))
    await tx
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
// The image sets OPUS_TOOLS_BIN; without it (Compose) recordings stay WAV.
const audio = process.env.OPUS_TOOLS_BIN ? opusCodec(process.env.OPUS_TOOLS_BIN) : undefined;
const deps = { sql, db, store: objectStore(), audio };
await consume(db, inbox, connection, "calls_media.extensions", async (tx, e) => {
  await mailboxUpsert(tx, e);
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
      if (input.extensionId)
        filters.push(arrayContains(callLegs.extensionIds, [input.extensionId]));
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
  {
    "/api/v1/audio-assets": 10 * 1024 * 1024,
    // Six hours of 8 kHz 16-bit mono is 345.6 MB.
    "/internal/recordings": 400 * 1024 * 1024,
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
if (audio) startTranscoding(deps, audio);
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

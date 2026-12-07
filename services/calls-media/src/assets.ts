import { createHash, randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray, isNull, lt, or, sql, type AnyColumn } from "drizzle-orm";
import type { PgDatabase } from "drizzle-orm/pg-core";
import type { PostgresJsQueryResultHKT } from "drizzle-orm/postgres-js";
import { implement, ORPCError } from "@orpc/server";
import { callsApi, id as uuid, internalBusinessInput, mediaCursorInput } from "@pbx/contracts/api";
import { paidActor } from "@pbx/runtime/auth";
import type { database } from "@pbx/runtime/database";
import { requireInternal, type createApp, type RequestContext } from "@pbx/runtime/http";
import { WavParser } from "./wav.ts";
import type { ObjectStore } from "./storage.ts";
import type { AudioCodec } from "./opus.ts";
import { audioAssets, callRecordings, voicemailMailboxes, voicemailMessages } from "./schema.ts";
import { logger } from "@pbx/runtime/log";

/** `audio` is absent where opus-tools is not installed; recordings then stay WAV. */
export type Deps = Awaited<ReturnType<typeof database>> & {
  store: ObjectStore;
  audio?: AudioCodec | undefined;
};
export type Db = PgDatabase<PostgresJsQueryResultHKT>;
export type AssetKind = "greeting" | "recording" | "voicemail";

export async function storeAsset(
  { db, store }: Deps,
  input: {
    businessId: string;
    kind: AssetKind;
    name: string | null;
    body: ReadableStream<Uint8Array>;
    createdByUserId: string | null;
  },
  finish?: (tx: Db, assetId: string, sha256: string) => Promise<{ id: string; created: boolean }>,
) {
  const id = randomUUID(),
    key = `${input.businessId}/${id}.wav`;
  // Size, duration, and hash are known only once the body has streamed to storage.
  await db.insert(audioAssets).values({
    id,
    businessId: input.businessId,
    kind: input.kind,
    name: input.name,
    objectKey: key,
    byteSize: 0,
    durationMs: 0,
    sha256: "",
    status: "pending",
    createdByUserId: input.createdByUserId,
  });
  // Stream before opening the transaction so a slow upload holds no pooled connection. The sweep
  // may remove a pending asset whose upload outlasts its 15-minute grace; the intent check below
  // then removes the object this upload wrote.
  const hash = createHash("sha256"),
    wav = new WavParser();
  let byteSize = 0,
    durationMs = 0;
  await store.put(
    key,
    input.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          wav.write(chunk);
          hash.update(chunk);
          byteSize += chunk.length;
          controller.enqueue(chunk);
        },
        // Failing here, before the final part, keeps an invalid file out of storage.
        flush() {
          ({ durationMs } = wav.end());
        },
      }),
    ),
  );
  const outcome = await db.transaction(async (tx) => {
    const [intent] = await tx
      .select({ id: audioAssets.id })
      .from(audioAssets)
      .where(and(eq(audioAssets.id, id), eq(audioAssets.status, "pending")))
      .for("update");
    if (!intent) return null;
    const sha = hash.digest("hex");
    const result = finish ? await finish(tx, id, sha) : { id, created: true };
    await tx
      .update(audioAssets)
      .set({
        byteSize,
        durationMs,
        sha256: sha,
        status: result.created ? "ready" : "deleted",
        updatedAt: sql`now()`,
      })
      .where(eq(audioAssets.id, id));
    return result;
  });
  if (outcome) return outcome;
  await store.remove(key);
  throw new ORPCError("SERVICE_UNAVAILABLE", {
    message: "Upload intent expired; retry the upload",
  });
}
export async function discardAsset(tx: Db, id: string) {
  await tx
    .update(audioAssets)
    .set({ status: "deleted", updatedAt: sql`now()` })
    .where(eq(audioAssets.id, id));
}
/** The columns `assetResponse` needs. */
export const assetFile = {
  id: audioAssets.id,
  objectKey: audioAssets.objectKey,
  codec: audioAssets.codec,
  byteSize: audioAssets.byteSize,
};
export async function assetResponse(
  { store, audio }: Pick<Deps, "store" | "audio">,
  asset: { id: string; objectKey: string; codec: "wav" | "opus"; byteSize: number },
  signal?: AbortSignal,
) {
  if (asset.codec === "opus" && !audio)
    throw new ORPCError("SERVICE_UNAVAILABLE", { message: "Audio decoding unavailable" });
  const object = await store.get(asset.objectKey, signal);
  if (!object) throw new ORPCError("SERVICE_UNAVAILABLE", { message: "Audio storage unavailable" });
  const decoded = asset.codec === "opus";
  return new Response(decoded ? audio!.decode(object.body, asset.byteSize - 44) : object.body, {
    headers: {
      "content-type": "audio/wav",
      "content-length": String(decoded ? asset.byteSize : object.byteSize),
      "content-disposition": `inline; filename="${asset.id}.wav"`,
      "x-content-type-options": "nosniff",
      "cache-control": "private, no-store",
    },
  });
}
export function mediaCursor(cursor?: string): [string, string] | null {
  if (!cursor) return null;
  try {
    const value: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString());
    if (!Array.isArray(value) || value.length !== 2 || typeof value[0] !== "string")
      throw new Error();
    const parsed = mediaCursorInput.parse([
      value[0].replace(" ", "T").replace(/([+-]\d\d)$/, "$1:00"),
      value[1],
    ]);
    return [value[0], parsed[1]];
  } catch {
    throw new ORPCError("BAD_REQUEST", { message: "Invalid cursor" });
  }
}
export function afterCursor(
  time: AnyColumn,
  id: AnyColumn,
  cursor: [string, string] | null,
  order: "asc" | "desc" = "desc",
) {
  if (!cursor) return undefined;
  return order === "asc"
    ? sql`(${time}, ${id}) > (${cursor[0]}::timestamptz, ${cursor[1]}::uuid)`
    : sql`(${time}, ${id}) < (${cursor[0]}::timestamptz, ${cursor[1]}::uuid)`;
}
export function nextCursor(rows: { id: string }[], limit: number, date: string) {
  return rows.length > limit
    ? Buffer.from(JSON.stringify([date, rows[limit - 1]!.id])).toString("base64url")
    : null;
}

const metadata = (r: typeof audioAssets.$inferSelect) => ({
  id: r.id,
  name: r.name,
  byteSize: r.byteSize,
  durationMs: r.durationMs,
  sha256: r.sha256,
  createdAt: new Date(r.createdAt).toISOString(),
  createdByUserId: r.createdByUserId,
});
export const readyGreeting = (business: string, id: string) =>
  and(
    eq(audioAssets.id, id),
    eq(audioAssets.businessId, business),
    eq(audioAssets.kind, "greeting"),
    eq(audioAssets.status, "ready"),
  );
async function greeting(deps: Deps, business: string, id: string) {
  const [row] = await deps.db.select().from(audioAssets).where(readyGreeting(business, id));
  if (!row) throw new ORPCError("NOT_FOUND", { message: "Greeting not found" });
  return row;
}
export function assetHandlers(deps: Deps) {
  const base = implement(callsApi).$context<RequestContext>().audioAssets;
  return {
    upload: base.upload.handler(async ({ input, context }) => {
      const who = await paidActor(context.headers);
      const result = await storeAsset(deps, {
        businessId: who.businessId,
        kind: "greeting",
        name: input.query.name ?? null,
        body: input.body.stream(),
        createdByUserId: who.userId,
      });
      return { id: result.id };
    }),
    get: base.get.handler(async ({ input, context }) =>
      metadata(await greeting(deps, (await paidActor(context.headers)).businessId, input.id)),
    ),
    list: base.list.handler(async ({ input, context }) => {
      const who = await paidActor(context.headers),
        cursor = mediaCursor(input.cursor);
      const rows = await deps.db
        .select()
        .from(audioAssets)
        .where(
          and(
            eq(audioAssets.businessId, who.businessId),
            eq(audioAssets.kind, "greeting"),
            eq(audioAssets.status, "ready"),
            afterCursor(audioAssets.createdAt, audioAssets.id, cursor),
          ),
        )
        .orderBy(desc(audioAssets.createdAt), desc(audioAssets.id))
        .limit(input.limit + 1);
      return {
        items: rows.slice(0, input.limit).map(metadata),
        nextCursor: nextCursor(
          rows,
          input.limit,
          rows[Math.min(rows.length, input.limit) - 1]?.createdAt ?? "",
        ),
      };
    }),
    content: base.content.handler(() => {
      throw new ORPCError("NOT_FOUND");
    }),
    delete: base.delete.handler(async ({ input, context }) => {
      const who = await paidActor(context.headers);
      await deps.db.transaction(async (tx) => {
        const [row] = await tx
          .select()
          .from(audioAssets)
          .where(readyGreeting(who.businessId, input.id))
          .for("update");
        if (!row || (who.role !== "admin" && row.createdByUserId !== who.userId))
          throw new ORPCError("NOT_FOUND", { message: "Greeting not found" });
        const [reference] = await tx
          .select({ id: voicemailMailboxes.id })
          .from(voicemailMailboxes)
          .where(eq(voicemailMailboxes.greetingAssetId, input.id))
          .limit(1);
        if (reference)
          throw new ORPCError("CONFLICT", { message: "Greeting is assigned to a mailbox" });
        await discardAsset(tx, input.id);
      });
      return { ok: true };
    }),
  };
}
export function registerAssetContent(app: ReturnType<typeof createApp>, deps: Deps) {
  app.get("/api/v1/audio-assets/:id/content", async (c) => {
    const who = await paidActor(c.req.raw.headers);
    const id = uuid.safeParse(c.req.param("id"));
    if (!id.success) throw new ORPCError("BAD_REQUEST");
    const asset = await greeting(deps, who.businessId, id.data);
    return assetResponse(deps, asset, c.req.raw.signal);
  }); // IVR greetings played by FreeSWITCH through Telephony.
  app.get("/internal/audio-assets/:id/content", async (c) => {
    requireInternal(c.req.raw.headers);
    const query = internalBusinessInput.safeParse(c.req.query());
    const id = uuid.safeParse(c.req.param("id"));
    if (!query.success || !id.success) throw new ORPCError("BAD_REQUEST");
    const asset = await greeting(deps, query.data.businessId, id.data);
    return assetResponse(deps, asset, c.req.raw.signal);
  });
}
const sweepable = or(
  eq(audioAssets.status, "deleted"),
  and(
    eq(audioAssets.status, "pending"),
    lt(audioAssets.updatedAt, sql`now() - interval '15 minutes'`),
  ),
);
/** Removes one batch of deleted or abandoned assets; returns how many it removed. */
export async function sweepAssets(deps: Deps): Promise<number> {
  // Bound each status query so the existing (status, updated_at) index can serve the batch.
  const batches = await Promise.all(
    (["deleted", "pending"] as const).map((status) =>
      deps.db
        .select({ id: audioAssets.id, updatedAt: audioAssets.updatedAt })
        .from(audioAssets)
        .where(
          and(
            eq(audioAssets.status, status),
            status === "pending"
              ? lt(audioAssets.updatedAt, sql`now() - interval '15 minutes'`)
              : undefined,
          ),
        )
        .orderBy(audioAssets.updatedAt)
        .limit(20),
    ),
  );
  const candidates = batches
    .flat()
    .sort((a, b) => a.updatedAt.getTime() - b.updatedAt.getTime())
    .slice(0, 20);
  let removed = 0;
  for (const { id } of candidates) {
    try {
      await deps.db.transaction(async (tx) => {
        const [row] = await tx
          .select({ objectKey: audioAssets.objectKey, transcodeKey: audioAssets.transcodeKey })
          .from(audioAssets)
          .where(and(eq(audioAssets.id, id), sweepable))
          .for("update", { skipLocked: true });
        if (!row) return;
        // Move unsuccessful attempts behind older work; pending retries wait another 15 minutes.
        await tx
          .update(audioAssets)
          .set({ updatedAt: sql`now()` })
          .where(eq(audioAssets.id, id));
        const [reference] = await tx
          .select({ id: callRecordings.id })
          .from(callRecordings)
          .where(eq(callRecordings.assetId, id))
          .unionAll(
            tx
              .select({ id: voicemailMailboxes.id })
              .from(voicemailMailboxes)
              .where(eq(voicemailMailboxes.greetingAssetId, id)),
          )
          .unionAll(
            tx
              .select({ id: voicemailMessages.id })
              .from(voicemailMessages)
              .where(eq(voicemailMessages.assetId, id)),
          )
          .limit(1);
        if (reference) return;
        try {
          await deps.store.remove(row.objectKey);
          if (row.transcodeKey) await deps.store.remove(row.transcodeKey);
        } catch (error) {
          logger.error({ err: error }, "audio_cleanup_failed");
          return;
        }
        await tx.delete(audioAssets).where(eq(audioAssets.id, id));
        removed++;
      });
    } catch (error) {
      logger.error({ err: error }, "audio_cleanup_failed");
    }
  }
  return removed;
}
const expiryBatch = 100;
/** Deletes call recordings 7 days after they start; voicemail stays until a user deletes it. */
export async function expireRecordings(deps: Deps): Promise<number> {
  return deps.db.transaction(async (tx) => {
    const expired = await tx
      .select({ id: callRecordings.id, assetId: callRecordings.assetId })
      .from(callRecordings)
      .where(
        and(
          isNull(callRecordings.deletedAt),
          lt(callRecordings.startedAt, sql`now() - interval '7 days'`),
        ),
      )
      .orderBy(asc(callRecordings.startedAt))
      .limit(expiryBatch)
      .for("update", { skipLocked: true });
    if (!expired.length) return 0;
    await tx
      .update(callRecordings)
      .set({ assetId: null, deletedAt: sql`now()` })
      .where(
        inArray(
          callRecordings.id,
          expired.map((r) => r.id),
        ),
      );
    // recordings_live_asset guarantees an asset while deleted_at is null; sweepAssets removes it.
    await tx
      .update(audioAssets)
      .set({ status: "deleted", updatedAt: sql`now()` })
      .where(
        inArray(
          audioAssets.id,
          expired.map((r) => r.assetId!),
        ),
      );
    return expired.length;
  });
}
export function startSweep(deps: Deps) {
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try {
      while ((await expireRecordings(deps)) === expiryBatch);
      // A busy day expires thousands of recordings an hour, more than one batch a minute removes.
      while ((await sweepAssets(deps)) > 0);
    } catch (error) {
      logger.error({ err: error }, "audio_cleanup_failed");
    } finally {
      running = false;
    }
  };
  void run();
  setInterval(() => void run(), 60000).unref();
}

import { createHash } from "node:crypto";
import { and, asc, desc, eq, getTableColumns, isNull, sql } from "drizzle-orm";
import { implement, ORPCError } from "@orpc/server";
import { callsApi, id as uuid, internalRecordingInput } from "@pbx/contracts/api";
import { paidActor } from "@pbx/runtime/auth";
import { requireInternal, type createApp, type RequestContext } from "@pbx/runtime/http";
import {
  afterCursor,
  assetResponse,
  discardAsset,
  mediaCursor,
  nextCursor,
  storeAsset,
  type Db,
  type Deps,
} from "./assets.ts";
import { audioAssets, callRecordings } from "./schema.ts";

const live = (business: string) =>
  and(
    eq(callRecordings.businessId, business),
    isNull(callRecordings.deletedAt),
    eq(audioAssets.status, "ready"),
  );
const recordings = (db: Db) =>
  db
    .select({
      id: callRecordings.id,
      sessionId: callRecordings.sessionId,
      sourceLegId: callRecordings.sourceLegId,
      startedAt: callRecordings.startedAt,
      durationMs: audioAssets.durationMs,
      byteSize: audioAssets.byteSize,
    })
    .from(callRecordings)
    .innerJoin(audioAssets, eq(audioAssets.id, callRecordings.assetId));
const item = <T extends { startedAt: string }>(r: T) => ({
  ...r,
  startedAt: new Date(r.startedAt).toISOString(),
});
export async function listRecordings(
  deps: Deps,
  business: string,
  input: { sessionId?: string | undefined; limit: number; cursor?: string | undefined },
) {
  const cursor = mediaCursor(input.cursor);
  const rows = await recordings(deps.db)
    .where(
      and(
        live(business),
        input.sessionId ? eq(callRecordings.sessionId, input.sessionId) : undefined,
        afterCursor(callRecordings.startedAt, callRecordings.id, cursor),
      ),
    )
    .orderBy(desc(callRecordings.startedAt), desc(callRecordings.id))
    .limit(input.limit + 1);
  return {
    items: rows.slice(0, input.limit).map(item),
    nextCursor: nextCursor(
      rows,
      input.limit,
      rows[Math.min(rows.length, input.limit) - 1]?.startedAt ?? "",
    ),
  };
}
export async function sessionRecordings(deps: Deps, business: string, sessionId: string) {
  const rows = await recordings(deps.db)
    .where(and(live(business), eq(callRecordings.sessionId, sessionId)))
    .orderBy(asc(callRecordings.startedAt), asc(callRecordings.id));
  return rows.map(item);
}
export function recordingHandlers(deps: Deps) {
  const base = implement(callsApi).$context<RequestContext>().recordings;
  return {
    list: base.list.handler(async ({ input, context }) =>
      listRecordings(deps, (await paidActor(context.headers, true)).businessId, input),
    ),
    content: base.content.handler(() => {
      throw new ORPCError("NOT_FOUND");
    }),
    delete: base.delete.handler(async ({ input, context }) => {
      const who = await paidActor(context.headers, true);
      await deps.db.transaction(async (tx) => {
        const [row] = await tx
          .select({ assetId: callRecordings.assetId })
          .from(callRecordings)
          .where(
            and(
              eq(callRecordings.id, input.id),
              eq(callRecordings.businessId, who.businessId),
              isNull(callRecordings.deletedAt),
            ),
          )
          .for("update");
        if (!row) throw new ORPCError("NOT_FOUND", { message: "Recording not found" });
        await tx
          .update(callRecordings)
          .set({ assetId: null, deletedAt: sql`now()` })
          .where(eq(callRecordings.id, input.id));
        // recordings_live_asset guarantees an asset while deleted_at is null.
        await discardAsset(tx, row.assetId!);
      });
      return { ok: true };
    }),
  };
}
type Upload = ReturnType<typeof internalRecordingInput.parse>;
async function existing(db: Db, input: Upload, sha: string) {
  const [row] = await db
    .select({
      ...getTableColumns(callRecordings),
      sameTime: sql<boolean>`${callRecordings.startedAt} = ${input.startedAt}::timestamptz`,
    })
    .from(callRecordings)
    .where(eq(callRecordings.producerRecordingId, input.producerRecordingId));
  if (!row) return null;
  if (
    row.businessId !== input.businessId ||
    row.sessionId !== input.sessionId ||
    row.source !== (input.source ?? null) ||
    row.sourceLegId !== (input.sourceLegId ?? null) ||
    !row.sameTime ||
    row.uploadSha256 !== sha
  )
    throw new ORPCError("CONFLICT", { message: "Producer recording identity conflicts" });
  return { id: row.id, created: false };
}
export function registerRecordingRoutes(app: ReturnType<typeof createApp>, deps: Deps) {
  app.post("/internal/recordings", async (c) => {
    requireInternal(c.req.raw.headers);
    const parsed = internalRecordingInput.safeParse(c.req.query());
    if (!parsed.success)
      throw new ORPCError("BAD_REQUEST", { message: "Invalid recording metadata" });
    const input = parsed.data,
      bytes = new Uint8Array(await c.req.arrayBuffer());
    const sha = createHash("sha256").update(bytes).digest("hex");
    const prior = await existing(deps.db, input, sha);
    if (prior) return c.json({ id: prior.id }, 200);
    const result = await storeAsset(
      deps,
      { businessId: input.businessId, kind: "recording", name: null, bytes, createdByUserId: null },
      async (tx, asset) => {
        await tx.execute(
          sql`SELECT pg_advisory_xact_lock(hashtextextended(${`recording:${input.producerRecordingId}`}, 0))`,
        );
        const prior = await existing(tx, input, sha);
        if (prior) return prior;
        const [row] = await tx
          .insert(callRecordings)
          .values({
            businessId: input.businessId,
            assetId: asset,
            sessionId: input.sessionId,
            source: input.source ?? null,
            sourceLegId: input.sourceLegId ?? null,
            producerRecordingId: input.producerRecordingId,
            uploadSha256: sha,
            startedAt: input.startedAt,
          })
          .returning({ id: callRecordings.id });
        return { id: row!.id, created: true };
      },
    );
    return c.json({ id: result.id }, result.created ? 201 : 200);
  });
  app.get("/api/v1/recordings/:id/content", async (c) => {
    const who = await paidActor(c.req.raw.headers, true);
    const id = uuid.safeParse(c.req.param("id"));
    if (!id.success) throw new ORPCError("BAD_REQUEST");
    const [row] = await deps.db
      .select({ id: audioAssets.id, objectKey: audioAssets.objectKey })
      .from(callRecordings)
      .innerJoin(audioAssets, eq(audioAssets.id, callRecordings.assetId))
      .where(and(eq(callRecordings.id, id.data), live(who.businessId)));
    if (!row) throw new ORPCError("NOT_FOUND", { message: "Recording not found" });
    return assetResponse(deps.store, row, c.req.raw.signal);
  });
}

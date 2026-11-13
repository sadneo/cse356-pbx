import { createHash } from "node:crypto";
import { implement, ORPCError } from "@orpc/server";
import { callsApi, id as uuid, internalRecordingInput } from "@pbx/contracts/api";
import { paidActor } from "@pbx/runtime/auth";
import type { Sql, Transaction } from "@pbx/runtime/database";
import { requireInternal, type createApp, type RequestContext } from "@pbx/runtime/http";
import {
  assetResponse,
  discardAsset,
  mediaCursor,
  nextCursor,
  storeAsset,
  type Deps,
} from "./assets.ts";

type Recording = {
  id: string;
  session_id: string;
  source_leg_id: string | null;
  started_at: string;
  duration_ms: number;
  byte_size: number;
};
const item = (r: Recording) => ({
  id: r.id,
  sessionId: r.session_id,
  sourceLegId: r.source_leg_id,
  startedAt: new Date(r.started_at).toISOString(),
  durationMs: r.duration_ms,
  byteSize: r.byte_size,
});
export async function listRecordings(
  deps: Deps,
  business: string,
  input: { sessionId?: string | undefined; limit: number; cursor?: string | undefined },
) {
  const cursor = mediaCursor(input.cursor),
    sql = deps.sql;
  const rows = await sql<
    Recording[]
  >`SELECT r.*, a.duration_ms, a.byte_size FROM calls_media.call_recordings r JOIN calls_media.audio_assets a ON a.id = r.asset_id
    WHERE r.business_id = ${business} AND r.deleted_at IS NULL AND a.status = 'ready'
    ${input.sessionId ? sql`AND r.session_id = ${input.sessionId}` : sql``}
    ${cursor ? sql`AND (r.started_at, r.id) < (${cursor[0]}::timestamptz, ${cursor[1]}::uuid)` : sql``}
    ORDER BY r.started_at DESC, r.id DESC LIMIT ${input.limit + 1}`;
  return {
    items: rows.slice(0, input.limit).map(item),
    nextCursor: nextCursor(
      rows,
      input.limit,
      rows[Math.min(rows.length, input.limit) - 1]?.started_at ?? "",
    ),
  };
}
export async function sessionRecordings(deps: Deps, business: string, sessionId: string) {
  const rows = await deps.sql<
    Recording[]
  >`SELECT r.*, a.duration_ms, a.byte_size FROM calls_media.call_recordings r JOIN calls_media.audio_assets a ON a.id = r.asset_id WHERE r.business_id = ${business} AND r.session_id = ${sessionId} AND r.deleted_at IS NULL AND a.status = 'ready' ORDER BY r.started_at, r.id`;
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
      await deps.sql.begin(async (tx) => {
        const [row] =
          await tx`SELECT asset_id FROM calls_media.call_recordings WHERE id = ${input.id} AND business_id = ${who.businessId} AND deleted_at IS NULL FOR UPDATE`;
        if (!row) throw new ORPCError("NOT_FOUND", { message: "Recording not found" });
        await tx`UPDATE calls_media.call_recordings SET asset_id = NULL, deleted_at = now() WHERE id = ${input.id}`;
        await discardAsset(tx, row.asset_id);
      });
      return { ok: true };
    }),
  };
}
type Upload = ReturnType<typeof internalRecordingInput.parse>;
async function existing(sql: Sql | Transaction, input: Upload, sha: string) {
  const [row] =
    await sql`SELECT * FROM calls_media.call_recordings WHERE producer_recording_id = ${input.producerRecordingId}`;
  if (!row) return null;
  if (
    row.business_id !== input.businessId ||
    row.session_id !== input.sessionId ||
    row.source !== (input.source ?? null) ||
    row.source_leg_id !== (input.sourceLegId ?? null) ||
    new Date(row.started_at).toISOString() !== new Date(input.startedAt).toISOString() ||
    row.upload_sha256 !== sha
  )
    throw new ORPCError("CONFLICT", { message: "Producer recording identity conflicts" });
  return { id: row.id as string, created: false };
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
    const prior = await existing(deps.sql, input, sha);
    if (prior) return c.json({ id: prior.id }, 200);
    const result = await storeAsset(
      deps,
      { businessId: input.businessId, kind: "recording", name: null, bytes, createdByUserId: null },
      async (tx, asset) => {
        await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`recording:${input.producerRecordingId}`}, 0))`;
        const prior = await existing(tx, input, sha);
        if (prior) return prior;
        const [row] =
          await tx`INSERT INTO calls_media.call_recordings (business_id, asset_id, session_id, source, source_leg_id, producer_recording_id, upload_sha256, started_at)
        VALUES (${input.businessId}, ${asset}, ${input.sessionId}, ${input.source ?? null}, ${input.sourceLegId ?? null}, ${input.producerRecordingId}, ${sha}, ${input.startedAt}) RETURNING id`;
        return { id: row!.id as string, created: true };
      },
    );
    return c.json({ id: result.id }, result.created ? 201 : 200);
  });
  app.get("/api/v1/recordings/:id/content", async (c) => {
    const who = await paidActor(c.req.raw.headers, true);
    const id = uuid.safeParse(c.req.param("id"));
    if (!id.success) throw new ORPCError("BAD_REQUEST");
    const [row] =
      await deps.sql`SELECT a.id, a.object_key FROM calls_media.call_recordings r JOIN calls_media.audio_assets a ON a.id = r.asset_id WHERE r.id = ${id.data} AND r.business_id = ${who.businessId} AND r.deleted_at IS NULL AND a.status = 'ready'`;
    if (!row) throw new ORPCError("NOT_FOUND", { message: "Recording not found" });
    return assetResponse(deps.store, { id: row.id, objectKey: row.object_key }, c.req.raw.signal);
  });
}

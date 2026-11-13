import { createHash, randomUUID } from "node:crypto";
import { implement, ORPCError } from "@orpc/server";
import { callsApi, id as uuid } from "@pbx/contracts/api";
import { paidActor } from "@pbx/runtime/auth";
import type { database, Transaction } from "@pbx/runtime/database";
import type { createApp, RequestContext } from "@pbx/runtime/http";
import { parseWav } from "./wav.ts";
import type { ObjectStore } from "./storage.ts";

export type Deps = Awaited<ReturnType<typeof database>> & { store: ObjectStore };
export type AssetKind = "greeting" | "recording" | "voicemail";

export async function storeAsset(
  { sql, store }: Deps,
  input: {
    businessId: string;
    kind: AssetKind;
    name: string | null;
    bytes: Uint8Array;
    createdByUserId: string | null;
  },
  finish?: (tx: Transaction, assetId: string) => Promise<{ id: string; created: boolean }>,
) {
  const { durationMs } = parseWav(input.bytes);
  const id = randomUUID(),
    key = `${input.businessId}/${id}.wav`;
  const sha = createHash("sha256").update(input.bytes).digest("hex");
  await sql`INSERT INTO calls_media.audio_assets (id, business_id, kind, name, object_key, byte_size, duration_ms, sha256, status, created_by_user_id)
    VALUES (${id}, ${input.businessId}, ${input.kind}, ${input.name}, ${key}, ${input.bytes.length}, ${durationMs}, ${sha}, 'pending', ${input.createdByUserId})`;
  return sql.begin(async (tx) => {
    const [intent] =
      await tx`SELECT id FROM calls_media.audio_assets WHERE id = ${id} AND status = 'pending' FOR UPDATE`;
    if (!intent)
      throw new ORPCError("SERVICE_UNAVAILABLE", {
        message: "Upload intent expired; retry the upload",
      });
    await store.put(key, input.bytes);
    const result = finish ? await finish(tx, id) : { id, created: true };
    await tx`UPDATE calls_media.audio_assets SET status = ${result.created ? "ready" : "deleted"}, updated_at = now() WHERE id = ${id}`;
    return result;
  });
}
export async function discardAsset(tx: Transaction, id: string) {
  await tx`UPDATE calls_media.audio_assets SET status = 'deleted', updated_at = now() WHERE id = ${id}`;
}
export async function assetResponse(
  store: ObjectStore,
  asset: { id: string; objectKey: string },
  signal?: AbortSignal,
) {
  const object = await store.get(asset.objectKey, signal);
  if (!object) throw new ORPCError("SERVICE_UNAVAILABLE", { message: "Audio storage unavailable" });
  return new Response(object.body, {
    headers: {
      "content-type": "audio/wav",
      "content-length": String(object.byteSize),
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
    if (
      !Array.isArray(value) ||
      value.length !== 2 ||
      typeof value[0] !== "string" ||
      !/^\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(?:\.\d{1,6})?(?:Z|[+-]\d\d(?::\d\d)?)$/.test(value[0]) ||
      !Number.isFinite(new Date(value[0]).getTime())
    )
      throw new Error();
    return [value[0], uuid.parse(value[1])];
  } catch {
    throw new ORPCError("BAD_REQUEST", { message: "Invalid cursor" });
  }
}
export function nextCursor(rows: { id: string }[], limit: number, date: string) {
  return rows.length > limit
    ? Buffer.from(JSON.stringify([date, rows[limit - 1]!.id])).toString("base64url")
    : null;
}

type Asset = {
  id: string;
  name: string | null;
  byte_size: number;
  duration_ms: number;
  sha256: string;
  created_at: string;
  created_by_user_id: string | null;
  object_key: string;
};
const metadata = (r: Asset) => ({
  id: r.id,
  name: r.name,
  byteSize: r.byte_size,
  durationMs: r.duration_ms,
  sha256: r.sha256,
  createdAt: new Date(r.created_at).toISOString(),
  createdByUserId: r.created_by_user_id,
});
async function greeting(deps: Deps, business: string, id: string) {
  const [row] = await deps.sql<
    Asset[]
  >`SELECT * FROM calls_media.audio_assets WHERE id = ${id} AND business_id = ${business} AND kind = 'greeting' AND status = 'ready'`;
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
        bytes: new Uint8Array(await input.body.arrayBuffer()),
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
      const rows = await deps.sql<
        Asset[]
      >`SELECT * FROM calls_media.audio_assets WHERE business_id = ${who.businessId} AND kind = 'greeting' AND status = 'ready'
        ${cursor ? deps.sql`AND (created_at, id) < (${cursor[0]}::timestamptz, ${cursor[1]}::uuid)` : deps.sql``} ORDER BY created_at DESC, id DESC LIMIT ${input.limit + 1}`;
      return {
        items: rows.slice(0, input.limit).map(metadata),
        nextCursor: nextCursor(
          rows,
          input.limit,
          rows[Math.min(rows.length, input.limit) - 1]?.created_at ?? "",
        ),
      };
    }),
    content: base.content.handler(() => {
      throw new ORPCError("NOT_FOUND");
    }),
    delete: base.delete.handler(async ({ input, context }) => {
      const who = await paidActor(context.headers);
      await deps.sql.begin(async (tx) => {
        const [row] =
          await tx`SELECT * FROM calls_media.audio_assets WHERE id = ${input.id} AND business_id = ${who.businessId} AND kind = 'greeting' AND status = 'ready' FOR UPDATE`;
        if (!row || (who.role !== "admin" && row.created_by_user_id !== who.userId))
          throw new ORPCError("NOT_FOUND", { message: "Greeting not found" });
        const references =
          await tx`SELECT 1 FROM calls_media.voicemail_mailboxes WHERE greeting_asset_id = ${input.id} LIMIT 1`;
        if (references.length)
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
    return assetResponse(
      deps.store,
      { id: asset.id, objectKey: asset.object_key },
      c.req.raw.signal,
    );
  });
}
export async function sweepAssets(deps: Deps) {
  const candidates =
    await deps.sql`SELECT id FROM calls_media.audio_assets WHERE status = 'deleted' OR (status = 'pending' AND updated_at < now() - interval '15 minutes') ORDER BY updated_at LIMIT 20`;
  for (const { id } of candidates) {
    try {
      await deps.sql.begin(async (tx) => {
        const [row] =
          await tx`SELECT * FROM calls_media.audio_assets WHERE id = ${id} AND (status = 'deleted' OR (status = 'pending' AND updated_at < now() - interval '15 minutes')) FOR UPDATE SKIP LOCKED`;
        if (!row) return;
        const references = await tx`SELECT 1 FROM calls_media.call_recordings WHERE asset_id = ${id}
            UNION ALL SELECT 1 FROM calls_media.voicemail_mailboxes WHERE greeting_asset_id = ${id}
            UNION ALL SELECT 1 FROM calls_media.voicemail_messages WHERE asset_id = ${id} LIMIT 1`;
        if (references.length) return;
        await deps.store.remove(row.object_key);
        await tx`DELETE FROM calls_media.audio_assets WHERE id = ${id}`;
      });
    } catch {
      console.error("audio_cleanup_failed");
    }
  }
}
export function startSweep(deps: Deps) {
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try {
      await sweepAssets(deps);
    } catch {
      console.error("audio_cleanup_failed");
    } finally {
      running = false;
    }
  };
  void run();
  setInterval(() => void run(), 60000).unref();
}

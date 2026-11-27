import { randomUUID } from "node:crypto";
import { and, desc, eq, isNotNull, isNull, lt, sql } from "drizzle-orm";
import { logger } from "@pbx/runtime/log";
import type { AudioCodec } from "./opus.ts";
import type { Deps } from "./assets.ts";
import { audioAssets } from "./schema.ts";
import { WavParser } from "./wav.ts";

const attemptMs = 5 * 60_000;

/**
 * Re-encodes stored call recordings from WAV to Opus, newest first, so the retained week takes
 * a fraction of the space. The API decodes them back to the same WAV (`assetResponse`).
 *
 * Each attempt records the object it is about to write in `transcode_key` before writing it, and
 * the replaced WAV after the swap, so an object outside `object_key` is always named in the row.
 * A lease older than an hour, well past the few minutes a six-hour recording takes, belongs to a
 * stopped attempt: its object is removed and the asset becomes eligible again.
 */
const stale = and(
  isNotNull(audioAssets.transcodeKey),
  lt(audioAssets.transcodeStartedAt, sql`now() - interval '1 hour'`),
);

/** Removes objects left by stopped attempts and releases their leases. */
export async function releaseStaleTranscodes(deps: Deps) {
  const leases = await deps.db
    .select({ id: audioAssets.id })
    .from(audioAssets)
    .where(stale)
    .limit(20);
  for (const { id } of leases) {
    try {
      // The row lock holds off a late swap until the lease is gone, so the swap then fails
      // instead of pointing the asset at the removed object.
      await deps.db.transaction(async (tx) => {
        const [row] = await tx
          .select({ key: audioAssets.transcodeKey })
          .from(audioAssets)
          .where(and(eq(audioAssets.id, id), stale))
          .for("update", { skipLocked: true });
        if (!row) return;
        await deps.store.remove(row.key!);
        await tx
          .update(audioAssets)
          .set({ transcodeKey: null, transcodeStartedAt: null })
          .where(eq(audioAssets.id, id));
      });
    } catch (error) {
      logger.error({ err: error, assetId: id }, "audio_transcode_failed");
    }
  }
}

/** Transcodes the newest eligible recording; false when none is left or the attempt failed. */
export async function transcodeNext(deps: Deps, audio: AudioCodec): Promise<boolean> {
  const claimed = await deps.db.transaction(async (tx) => {
    const [row] = await tx
      .select({
        id: audioAssets.id,
        businessId: audioAssets.businessId,
        objectKey: audioAssets.objectKey,
      })
      .from(audioAssets)
      .where(
        and(
          eq(audioAssets.kind, "recording"),
          eq(audioAssets.codec, "wav"),
          eq(audioAssets.status, "ready"),
          isNull(audioAssets.transcodeKey),
        ),
      )
      .orderBy(desc(audioAssets.createdAt))
      .limit(1)
      .for("update", { skipLocked: true });
    if (!row) return null;
    const key = `${row.businessId}/${row.id}.${randomUUID()}.opus`;
    await tx
      .update(audioAssets)
      .set({ transcodeKey: key, transcodeStartedAt: sql`now()` })
      .where(eq(audioAssets.id, row.id));
    return { ...row, key };
  });
  if (!claimed) return false;
  const { id, objectKey, key } = claimed;
  // On failure the lease stays, so the asset is retried once releaseStaleTranscodes clears it.
  // Returning false then pauses the loop instead of failing fast through every recording.
  try {
    // Bounds the download too if storage stalls mid-body; the upload has the same limit.
    const object = await deps.store.get(objectKey, AbortSignal.timeout(attemptMs));
    if (!object) throw new Error("Recording object is missing");
    const parser = new WavParser();
    let dataBytes = 0;
    const wav = object.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          parser.write(chunk);
          controller.enqueue(chunk);
        },
        flush() {
          ({ dataBytes } = parser.end());
        },
      }),
    );
    await deps.store.put(key, audio.encode(wav), "audio/ogg");
    const [swapped] = await deps.db
      .update(audioAssets)
      .set({
        objectKey: key,
        codec: "opus",
        byteSize: 44 + dataBytes,
        transcodeKey: objectKey,
        transcodeStartedAt: sql`now()`,
      })
      .where(
        and(
          eq(audioAssets.id, id),
          eq(audioAssets.objectKey, objectKey),
          eq(audioAssets.transcodeKey, key),
          eq(audioAssets.status, "ready"),
        ),
      )
      .returning({ id: audioAssets.id });
    // Deleted, expired, or released as stale meanwhile: the new object is the leftover.
    const leftover = swapped ? objectKey : key;
    await deps.store.remove(leftover);
    await deps.db
      .update(audioAssets)
      .set({ transcodeKey: null, transcodeStartedAt: null })
      .where(and(eq(audioAssets.id, id), eq(audioAssets.transcodeKey, leftover)));
    return true;
  } catch (error) {
    logger.error({ err: error, assetId: id }, "audio_transcode_failed");
    return false;
  }
}

export function startTranscoding(deps: Deps, audio: AudioCodec) {
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try {
      await releaseStaleTranscodes(deps);
      while (await transcodeNext(deps, audio));
    } catch (error) {
      logger.error({ err: error }, "audio_transcode_failed");
    } finally {
      running = false;
    }
  };
  void run();
  setInterval(() => void run(), 60000).unref();
}

// Delivers FreeSWITCH's recordings, voicemail, and undelivered CDRs, and Kamailio's undelivered
// call records. FreeSWITCH writes audio to <spool>/<route>/<query>.wav, where <route> is the
// Calls/media internal upload route and <query> its metadata (see xml.ts), and CDRs it could not
// post to <spool>/cdr/<uuid>.cdr.json. Kamailio appends JSON lines to
// <spool>/kamailio-cdr/cdr_<epoch>.jsonl and rotates to a new file every minute. A file is removed
// only after its receiver accepts it.
import { createReadStream } from "node:fs";
import { mkdir, open, readdir, rename, stat, unlink } from "node:fs/promises";
import { request } from "node:http";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { setTimeout as sleep } from "node:timers/promises";
import pMap from "p-map";
import { logger } from "@pbx/runtime/log";

export const spoolRoutes = ["recordings", "voicemail-messages", "cdr", "kamailio-cdr"] as const;
/** FreeSWITCH is still writing files modified more recently than this. */
const settleMs = 30_000;
/** Missing mailboxes may still be on their way from PBX; other failures may be outages. */
const retryMs = 24 * 60 * 60_000;
/** Audio uploads in flight per route; one at a time cannot keep up with a busy FreeSWITCH. CDRs
 * stay serial so they replay in order. */
const audioConcurrency = 6;

export type Upload = (route: string, query: string, path: string, size: number) => Promise<number>;

/** Drains every route at once, so a backlog of recordings never holds up voicemail or CDRs. */
export async function drainSpool(dir: string, upload: Upload, now = Date.now()) {
  await Promise.all(spoolRoutes.map((route) => drainRoute(dir, route, upload, now)));
}

/** Drains each route in its own loop until `signal` aborts. A pass over a large recordings backlog
 * can take hours, so files reaching other routes meanwhile go out on those routes' next passes. */
export async function runSpool(
  dir: string,
  upload: Upload,
  { intervalMs = 10_000, signal }: { intervalMs?: number; signal?: AbortSignal } = {},
) {
  await Promise.all(
    spoolRoutes.map(async (route) => {
      while (!signal?.aborted) {
        await drainRoute(dir, route, upload, Date.now()).catch((error: unknown) =>
          logger.error({ err: error, route }, "Spool upload pass failed"),
        );
        await sleep(intervalMs, undefined, { signal }).catch(() => {});
      }
    }),
  );
}

async function drainRoute(
  dir: string,
  route: (typeof spoolRoutes)[number],
  upload: Upload,
  now: number,
) {
  const files = (
    await readdir(join(dir, route)).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") logger.error({ err: error, route }, "Spool read failed");
      return [];
    })
  )
    .filter((file) => /\.(wav|json|jsonl)$/.test(file))
    .sort();
  // Kamailio still has its newest file open; equal-width epochs keep name order by age.
  if (route === "kamailio-cdr") files.pop();
  const deliver = async (name: string) => {
    const path = join(dir, route, name);
    const { mtimeMs, size } = await stat(path);
    if (now - mtimeMs < settleMs) return;
    // FreeSWITCH writes audio only as media arrives and sets the RIFF length when it closes the
    // file, so a call without media for a while looks settled before it is finished.
    if (name.endsWith(".wav") && now - mtimeMs <= retryMs && !(await wavComplete(path, size)))
      return;
    const query = name.replace(/\.wav$/, "");
    const status = await upload(route, query, path, size).catch((error: unknown) => {
      logger.warn({ err: error, route }, "Spooled upload failed; retry scheduled");
      return 0;
    });
    if (status >= 200 && status < 300) await unlink(path);
    else if (!retryable(status) || now - mtimeMs > retryMs) {
      logger.error({ route, status }, "Spooled upload rejected");
      await mkdir(join(dir, "failed", route), { recursive: true });
      await rename(path, join(dir, "failed", route, name));
    }
  };
  await pMap(files, deliver, {
    stopOnError: false,
    concurrency: route === "recordings" || route === "voicemail-messages" ? audioConcurrency : 1,
  });
}

/** No response, a mailbox not projected yet, a timeout, or a receiver that is down or overloaded. */
const retryable = (status: number) =>
  status === 0 || status === 404 || status === 408 || status === 429 || status >= 500;

async function wavComplete(path: string, size: number) {
  const file = await open(path);
  try {
    const { buffer, bytesRead } = await file.read(Buffer.alloc(8), 0, 8, 0);
    return bytesRead === 8 && buffer.readUInt32LE(4) + 8 === size;
  } finally {
    await file.close();
  }
}

const telephonyRoutes: Record<string, [path: string, contentType: string]> = {
  cdr: ["/internal/freeswitch/cdr", "application/json"],
  "kamailio-cdr": ["/internal/kamailio/cdr", "application/jsonl"],
};

// Uses node:http because fetch buffers a streamed body without backpressure, and a long
// recording would exceed the sidecar's memory limit.
export function spoolUpload(callsMediaUrl: string, telephonyUrl: string, token: string): Upload {
  return async (route, query, path, size) => {
    const [urlPath, contentType] = telephonyRoutes[route] ?? [];
    const req = request(
      urlPath ? `${telephonyUrl}${urlPath}` : `${callsMediaUrl}/internal/${route}?${query}`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": contentType ?? "audio/wav",
          "content-length": size,
        },
        // A six-hour recording is ~350 MB.
        signal: AbortSignal.timeout(5 * 60_000),
      },
    );
    const response = new Promise<number>((resolve) => {
      req.on("response", (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on("close", () => resolve(0));
    });
    // A receiver that rejects early (413) may close mid-body; its status still decides the outcome.
    const sendError = await pipeline(createReadStream(path), req).then(
      () => undefined,
      (error: unknown) => error,
    );
    const status = await response;
    if (status === 0) throw sendError ?? new Error("Connection closed without a response");
    return status;
  };
}

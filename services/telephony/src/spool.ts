// Delivers FreeSWITCH's recordings, voicemail, and undelivered CDRs, and Kamailio's undelivered
// call records. FreeSWITCH writes audio to <spool>/<route>/<query>.wav, where <route> is the
// Calls/media internal upload route and <query> its metadata (see xml.ts), and CDRs it could not
// post to <spool>/cdr/<uuid>.cdr.json. Kamailio appends JSON lines to
// <spool>/kamailio-cdr/cdr_<epoch>.jsonl and rotates to a new file every minute. A file is removed
// only after its receiver accepts it.
import { mkdir, readdir, readFile, rename, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { logger } from "@pbx/runtime/log";

export const spoolRoutes = ["recordings", "voicemail-messages", "cdr", "kamailio-cdr"] as const;
/** FreeSWITCH is still writing files modified more recently than this. */
const settleMs = 30_000;
/** Missing mailboxes may still be on their way from PBX; other failures may be outages. */
const retryMs = 24 * 60 * 60_000;

export type Upload = (route: string, query: string, body: Buffer) => Promise<number>;

export async function drainSpool(dir: string, upload: Upload, now = Date.now()) {
  for (const route of spoolRoutes) {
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
    for (const name of files) {
      const path = join(dir, route, name);
      const { mtimeMs } = await stat(path);
      if (now - mtimeMs < settleMs) continue;
      const query = name.replace(/\.wav$/, "");
      const status = await upload(route, query, await readFile(path)).catch((error: unknown) => {
        logger.warn({ err: error, route }, "Spooled upload failed; retry scheduled");
        return 0;
      });
      if (status >= 200 && status < 300) await unlink(path);
      else if (!(status === 0 || status === 404 || status >= 500) || now - mtimeMs > retryMs) {
        logger.error({ route, status }, "Spooled upload rejected");
        await mkdir(join(dir, "failed", route), { recursive: true });
        await rename(path, join(dir, "failed", route, name));
      }
    }
  }
}

const telephonyRoutes: Record<string, [path: string, contentType: string]> = {
  cdr: ["/internal/freeswitch/cdr", "application/json"],
  "kamailio-cdr": ["/internal/kamailio/cdr", "application/jsonl"],
};

export function spoolUpload(callsMediaUrl: string, telephonyUrl: string, token: string): Upload {
  return async (route, query, body) => {
    const [path, contentType] = telephonyRoutes[route] ?? [];
    return (
      await fetch(path ? `${telephonyUrl}${path}` : `${callsMediaUrl}/internal/${route}?${query}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": contentType ?? "audio/wav",
        },
        body,
        signal: AbortSignal.timeout(60_000),
      })
    ).status;
  };
}

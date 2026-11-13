// Delivers FreeSWITCH's recordings, voicemail, and undelivered CDRs. FreeSWITCH writes audio to
// <spool>/<route>/<query>.wav, where <route> is the Calls/media internal upload route and <query>
// its metadata (see xml.ts), and CDRs it could not post to <spool>/cdr/<uuid>.cdr.json. A file is
// removed only after its receiver accepts it.
import { mkdir, readdir, readFile, rename, stat, unlink } from "node:fs/promises";
import { join } from "node:path";

export const spoolRoutes = ["recordings", "voicemail-messages", "cdr"] as const;
/** FreeSWITCH is still writing files modified more recently than this. */
const settleMs = 30_000;
/** Missing mailboxes may still be on their way from PBX; other failures may be outages. */
const retryMs = 24 * 60 * 60_000;

export type Upload = (route: string, query: string, body: Buffer) => Promise<number>;

export async function drainSpool(dir: string, upload: Upload, now = Date.now()) {
  for (const route of spoolRoutes) {
    const files = await readdir(join(dir, route)).catch(() => []);
    for (const name of files.filter((file) => /\.(wav|json)$/.test(file))) {
      const path = join(dir, route, name);
      const { mtimeMs } = await stat(path);
      if (now - mtimeMs < settleMs) continue;
      const query = name.replace(/\.wav$/, "");
      const status = await upload(route, query, await readFile(path)).catch(() => 0);
      if (status >= 200 && status < 300) await unlink(path);
      else if (!(status === 0 || status === 404 || status >= 500) || now - mtimeMs > retryMs) {
        console.error("Spooled upload rejected", route, status);
        await mkdir(join(dir, "failed", route), { recursive: true });
        await rename(path, join(dir, "failed", route, name));
      }
    }
  }
}

export function spoolUpload(callsMediaUrl: string, telephonyUrl: string, token: string): Upload {
  return async (route, query, body) =>
    (
      await fetch(
        route === "cdr"
          ? `${telephonyUrl}/internal/freeswitch/cdr`
          : `${callsMediaUrl}/internal/${route}?${query}`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": route === "cdr" ? "application/json" : "audio/wav",
          },
          body,
          signal: AbortSignal.timeout(60_000),
        },
      )
    ).status;
}

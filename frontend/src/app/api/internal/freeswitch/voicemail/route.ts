import { randomUUID } from "node:crypto";
import { and, callLogs, eq, extensions, getDatabase, tenants, voicemails } from "@pbx/db";
import { jsonResponse, readMultipartForm, rejectUnauthorizedInternal } from "@/lib/internal-route";
import { putObject } from "@/lib/storage";
import { inspectWav } from "@/lib/wav";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_VOICEMAIL_BYTES = 10 * 1024 * 1024;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAILBOX_PATTERN = /^[a-z0-9_-]{1,40}$/;

/** Receives a finished recording from `upload-voicemail.sh` (multipart form). */
export async function POST(request: Request): Promise<Response> {
  const denied = rejectUnauthorizedInternal(request);
  if (denied) return denied;

  const form = await readMultipartForm(request);
  if (form instanceof Response) return form;

  const audio = form.get("audio");
  const tenantId = String(form.get("tenantId") ?? "");
  const callUuid = String(form.get("callUuid") ?? "");
  const mailbox = String(form.get("mailbox") ?? "general");

  if (!(audio instanceof File)) return jsonResponse({ error: "audio file is required" }, 400);
  if (!UUID_PATTERN.test(tenantId) || !UUID_PATTERN.test(callUuid)) {
    return jsonResponse({ error: "tenantId and callUuid must be UUIDs" }, 400);
  }
  if (!MAILBOX_PATTERN.test(mailbox)) return jsonResponse({ error: "invalid mailbox" }, 400);
  if (audio.size === 0 || audio.size > MAX_VOICEMAIL_BYTES) {
    return jsonResponse({ error: "recording is empty or too large" }, 413);
  }

  const bytes = new Uint8Array(await audio.arrayBuffer());
  const wav = inspectWav(bytes);
  if (!wav.ok) return jsonResponse({ error: `invalid recording: ${wav.reason}` }, 400);

  const db = getDatabase();
  const [tenant] = await db
    .select({ id: tenants.id })
    .from(tenants)
    .where(eq(tenants.id, tenantId))
    .limit(1);
  if (!tenant) return jsonResponse({ error: "unknown tenant" }, 404);

  // The call log usually does not exist yet (CDR arrives after hangup); the CDR handler fills it in.
  const [call] = await db
    .select({ callerNumber: callLogs.callerNumber })
    .from(callLogs)
    .where(and(eq(callLogs.callUuid, callUuid), eq(callLogs.tenantId, tenantId)))
    .limit(1);

  const [extension] = await db
    .select({ id: extensions.id })
    .from(extensions)
    .where(and(eq(extensions.tenantId, tenantId), eq(extensions.number, mailbox)))
    .limit(1);

  const objectKey = `tenants/${tenantId}/voicemail/${callUuid}-${randomUUID()}.wav`;
  await putObject(objectKey, bytes, "audio/wav");

  const [row] = await db
    .insert(voicemails)
    .values({
      tenantId,
      mailbox,
      extensionId: extension?.id ?? null,
      callUuid,
      callerNumber: call?.callerNumber ?? null,
      objectKey,
      sizeBytes: bytes.byteLength,
      durationSec: Math.max(1, Math.round(wav.info.durationMs / 1000)),
    })
    .returning({ id: voicemails.id });

  return jsonResponse({ id: row?.id }, 201);
}

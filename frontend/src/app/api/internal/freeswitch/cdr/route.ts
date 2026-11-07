import { getDatabase } from "@pbx/db";
import { parseCdr, storeCdr } from "@/lib/freeswitch/cdr";
import { jsonResponse, rejectUnauthorizedInternal } from "@/lib/internal-route";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_CDR_BYTES = 1024 * 1024;

/** mod_json_cdr posts one raw JSON document when a call ends. */
export async function POST(request: Request): Promise<Response> {
  const denied = rejectUnauthorizedInternal(request);
  if (denied) return denied;

  const text = await request.text();
  if (text.length > MAX_CDR_BYTES) return jsonResponse({ error: "CDR too large" }, 413);

  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    // FreeSWITCH would retry forever on errors; a malformed document can never succeed.
    return jsonResponse({ ignored: true, reason: "invalid JSON" });
  }

  const cdr = parseCdr(body);
  if (!cdr) return jsonResponse({ ignored: true, reason: "not a call record" });

  // Database failures bubble up as 500 so FreeSWITCH retries and keeps the file on disk.
  const { stored } = await storeCdr(getDatabase(), cdr);
  return jsonResponse({ stored }, stored ? 201 : 200);
}

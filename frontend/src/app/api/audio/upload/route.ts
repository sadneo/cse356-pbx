import { revalidatePath } from "next/cache";
import { apiError, apiOk, authenticateApiRequest } from "@/lib/api-auth";
import { MAX_AUDIO_BYTES, storeUploadedAudio } from "@/lib/audio-assets";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Fallback upload through this server, used when the browser cannot reach storage directly
 * (storage without CORS support, or a network that blocks it).
 */
export async function POST(request: Request): Promise<Response> {
  const auth = await authenticateApiRequest(request, { manage: true, checkOrigin: true });
  if (auth instanceof Response) return auth;

  const declared = Number(request.headers.get("content-length") ?? 0);
  if (declared > MAX_AUDIO_BYTES + 64 * 1024)
    return apiError("The file is larger than 10 MB.", 413);

  const form = await request.formData().catch(() => null);
  const file = form?.get("file");
  const name = String(form?.get("name") ?? "")
    .trim()
    .slice(0, 80);
  if (!(file instanceof File)) return apiError("Choose a WAV file.", 400);
  if (!name) return apiError("Enter a name for the recording.", 400);

  const result = await storeUploadedAudio({
    tenantId: auth.tenant.id,
    name,
    bytes: new Uint8Array(await file.arrayBuffer()),
  });
  if (!result.ok) return apiError(result.error, result.status);
  revalidatePath("/dashboard/audio");
  return apiOk({ id: result.asset.id }, 201);
}

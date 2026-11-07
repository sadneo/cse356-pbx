import { z } from 'zod';
import { apiError, apiOk, authenticateApiRequest } from '@/lib/api-auth';
import { MAX_AUDIO_BYTES, audioObjectKey, newAssetId } from '@/lib/audio-assets';
import { presignUpload } from '@/lib/storage';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const bodySchema = z.object({
  size: z.number().int().positive().max(MAX_AUDIO_BYTES),
});

/**
 * Step 1 of a direct upload: hands the browser a short-lived URL to PUT the WAV file to storage.
 * Nothing is recorded yet; `/api/audio/complete` validates the stored file and creates the asset.
 */
export async function POST(request: Request): Promise<Response> {
  const auth = await authenticateApiRequest(request, { manage: true, checkOrigin: true });
  if (auth instanceof Response) return auth;

  const body = bodySchema.safeParse(await request.json().catch(() => null));
  if (!body.success) return apiError('The file is empty or larger than 10 MB.', 400);

  const assetId = newAssetId();
  const uploadUrl = await presignUpload(audioObjectKey(auth.tenant.id, assetId), 'audio/wav');
  return apiOk({ assetId, uploadUrl });
}

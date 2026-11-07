import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { apiError, apiOk, authenticateApiRequest } from '@/lib/api-auth';
import { finalizeDirectUpload } from '@/lib/audio-assets';
import { isUniqueViolation } from '@/lib/db-errors';
import { uuidSchema } from '@/lib/validation';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const bodySchema = z.object({
  assetId: uuidSchema,
  name: z.string().trim().min(1).max(80),
});

/** Step 2 of a direct upload: checks the stored file and registers it as an audio asset. */
export async function POST(request: Request): Promise<Response> {
  const auth = await authenticateApiRequest(request, { manage: true, checkOrigin: true });
  if (auth instanceof Response) return auth;

  const body = bodySchema.safeParse(await request.json().catch(() => null));
  if (!body.success) return apiError('Enter a name for the recording.', 400);

  try {
    const result = await finalizeDirectUpload({
      tenantId: auth.tenant.id,
      assetId: body.data.assetId,
      name: body.data.name,
    });
    if (!result.ok) return apiError(result.error, result.status);
    revalidatePath('/dashboard/audio');
    return apiOk({ id: result.asset.id }, 201);
  } catch (error) {
    if (isUniqueViolation(error)) return apiError('This upload was already registered.', 409);
    throw error;
  }
}

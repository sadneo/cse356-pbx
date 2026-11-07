import { and, audioAssets, eq, getDatabase } from '@pbx/db';
import { apiError, authenticateApiRequest } from '@/lib/api-auth';
import { getObject } from '@/lib/storage';
import { uuidSchema } from '@/lib/validation';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Streams an uploaded prompt to the dashboard player. Only the owning business may listen. */
export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> },
): Promise<Response> {
  const auth = await authenticateApiRequest(request);
  if (auth instanceof Response) return auth;

  const { id } = await context.params;
  if (!uuidSchema.safeParse(id).success) return apiError('Not found', 404);

  const [asset] = await getDatabase()
    .select({ objectKey: audioAssets.objectKey })
    .from(audioAssets)
    .where(and(eq(audioAssets.id, id), eq(audioAssets.tenantId, auth.tenant.id)))
    .limit(1);
  if (!asset) return apiError('Not found', 404);

  const object = await getObject(asset.objectKey);
  if (!object) return apiError('Not found', 404);

  return new Response(object.body, {
    headers: {
      'Content-Type': 'audio/wav',
      ...(object.contentLength === undefined
        ? {}
        : { 'Content-Length': String(object.contentLength) }),
      'Cache-Control': 'private, no-store',
    },
  });
}

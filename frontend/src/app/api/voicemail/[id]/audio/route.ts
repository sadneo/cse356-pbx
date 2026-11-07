import { and, eq, getDatabase, voicemails } from '@pbx/db';
import { apiError, authenticateApiRequest } from '@/lib/api-auth';
import { getObject } from '@/lib/storage';
import { uuidSchema } from '@/lib/validation';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Streams a voicemail recording to the dashboard player. Only the owning business may listen. */
export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> },
): Promise<Response> {
  const auth = await authenticateApiRequest(request);
  if (auth instanceof Response) return auth;

  const { id } = await context.params;
  if (!uuidSchema.safeParse(id).success) return apiError('Not found', 404);

  const [message] = await getDatabase()
    .select({ objectKey: voicemails.objectKey })
    .from(voicemails)
    .where(and(eq(voicemails.id, id), eq(voicemails.tenantId, auth.tenant.id)))
    .limit(1);
  if (!message) return apiError('Not found', 404);

  const object = await getObject(message.objectKey);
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

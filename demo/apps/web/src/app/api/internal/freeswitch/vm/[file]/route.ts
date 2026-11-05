import { eq, getDatabase, voicemails } from '@pbx/db';
import { getServerEnv } from '@/lib/env';
import { verifyVoicemailSignature } from '@/lib/internal-auth';
import { getObject } from '@/lib/storage';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const FILE_PATTERN = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.wav$/i;

/**
 * Serves a voicemail WAV to FreeSWITCH during *98 playback. The URL carries an HMAC of the
 * message id instead of credentials, so it can sit safely in dialplan XML and FreeSWITCH logs.
 */
export async function GET(
  request: Request,
  context: { params: Promise<{ file: string }> },
): Promise<Response> {
  const { file } = await context.params;
  const match = FILE_PATTERN.exec(file);
  const signature = new URL(request.url).searchParams.get('sig') ?? '';
  const messageId = match?.[1]?.toLowerCase();

  if (
    !messageId ||
    !verifyVoicemailSignature(messageId, signature, getServerEnv().FREESWITCH_XML_CURL_SECRET)
  ) {
    return new Response('Forbidden', { status: 403 });
  }

  const [message] = await getDatabase()
    .select({ objectKey: voicemails.objectKey })
    .from(voicemails)
    .where(eq(voicemails.id, messageId))
    .limit(1);
  if (!message) return new Response('Not found', { status: 404 });

  const object = await getObject(message.objectKey);
  if (!object) return new Response('Not found', { status: 404 });

  return new Response(object.body, {
    headers: {
      'Content-Type': 'audio/wav',
      ...(object.contentLength === undefined
        ? {}
        : { 'Content-Length': String(object.contentLength) }),
      'Cache-Control': 'private, max-age=3600',
    },
  });
}

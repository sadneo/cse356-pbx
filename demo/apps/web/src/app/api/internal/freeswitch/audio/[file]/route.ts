import { audioAssets, eq, getDatabase } from '@pbx/db';
import { getServerEnv } from '@/lib/env';
import { verifyAssetSignature } from '@/lib/internal-auth';
import { getObject } from '@/lib/storage';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const FILE_PATTERN = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.wav$/i;

/**
 * Serves an uploaded prompt to FreeSWITCH (`playback http://...`). The URL carries an HMAC of the
 * asset id instead of credentials, so it can sit safely in dialplan XML and FreeSWITCH logs.
 */
export async function GET(
  request: Request,
  context: { params: Promise<{ file: string }> },
): Promise<Response> {
  const { file } = await context.params;
  const match = FILE_PATTERN.exec(file);
  const signature = new URL(request.url).searchParams.get('sig') ?? '';
  const assetId = match?.[1]?.toLowerCase();

  if (
    !assetId ||
    !verifyAssetSignature(assetId, signature, getServerEnv().FREESWITCH_XML_CURL_SECRET)
  ) {
    return new Response('Forbidden', { status: 403 });
  }

  const [asset] = await getDatabase()
    .select({ objectKey: audioAssets.objectKey })
    .from(audioAssets)
    .where(eq(audioAssets.id, assetId))
    .limit(1);
  if (!asset) return new Response('Not found', { status: 404 });

  const object = await getObject(asset.objectKey);
  if (!object) return new Response('Not found', { status: 404 });

  return new Response(object.body, {
    headers: {
      'Content-Type': 'audio/wav',
      ...(object.contentLength === undefined
        ? {}
        : { 'Content-Length': String(object.contentLength) }),
      // A prompt id is never reused for different audio, so FreeSWITCH may cache it forever.
      'Cache-Control': 'private, max-age=31536000, immutable',
    },
  });
}

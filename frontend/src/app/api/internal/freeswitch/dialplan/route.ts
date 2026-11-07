import { getDatabase } from '@pbx/db';
import { notFoundDocument } from '@pbx/ivr';
import { getServerEnv } from '@/lib/env';
import { buildDialplanResponse } from '@/lib/freeswitch/dialplan';
import { createDialplanRepository } from '@/lib/freeswitch/repository';
import { buildAudioUrl, buildVoicemailUrl } from '@/lib/internal-auth';
import { rejectUnauthorizedInternal, xmlResponse } from '@/lib/internal-route';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * mod_xml_curl dialplan endpoint. FreeSWITCH POSTs a form for every dialplan lookup (business
 * number or IVR node) and receives the XML for exactly that destination.
 */
export async function POST(request: Request): Promise<Response> {
  const denied = rejectUnauthorizedInternal(request);
  if (denied) return denied;

  const env = getServerEnv();
  const params = new URLSearchParams(await request.text());

  try {
    const xml = await buildDialplanResponse(params, createDialplanRepository(getDatabase()), {
      kamailioSipUri: env.KAMAILIO_SIP_URI,
      audioUrl: (assetId) =>
        buildAudioUrl(env.FREESWITCH_WEB_BASE_URL, assetId, env.FREESWITCH_XML_CURL_SECRET),
      voicemailAudioUrl: (id) =>
        buildVoicemailUrl(env.FREESWITCH_WEB_BASE_URL, id, env.FREESWITCH_XML_CURL_SECRET),
      recordingsDir: '/var/lib/freeswitch/recordings',
      voicemailUploadScript: '/usr/local/bin/upload-voicemail.sh',
      recordingUploadScript: '/usr/local/bin/upload-recording.sh',
      now: () => new Date(),
      log: (message) => console.warn(`[dialplan] ${message}`),
    });
    return xmlResponse(xml);
  } catch (error) {
    console.error('[dialplan] lookup failed', error);
    // "Not found" makes FreeSWITCH use its static fallback dialplan, which rejects the call cleanly.
    return xmlResponse(notFoundDocument());
  }
}

import { createHash, createHmac, timingSafeEqual } from "node:crypto";

export interface InternalCredentials {
  user: string;
  secret: string;
}

/** Hashing first makes both sides the same length, so the comparison leaks nothing about length. */
function digest(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

/**
 * Checks an HTTP basic-auth header against the shared FreeSWITCH credentials in constant time.
 * Every `/api/internal/*` route calls this before doing any work.
 */
export function isAuthorizedInternalRequest(
  authorizationHeader: string | null,
  expected: InternalCredentials,
): boolean {
  if (!authorizationHeader?.startsWith("Basic ")) return false;
  let decoded: string;
  try {
    decoded = Buffer.from(authorizationHeader.slice("Basic ".length), "base64").toString("utf8");
  } catch {
    return false;
  }
  return timingSafeEqual(digest(decoded), digest(`${expected.user}:${expected.secret}`));
}

/** Signature that lets FreeSWITCH download one prompt without embedding credentials in URLs. */
export function signAssetId(assetId: string, secret: string): string {
  return createHmac("sha256", secret).update(`audio:${assetId}`).digest("hex").slice(0, 32);
}

/** Verifies a signature from `signAssetId` in constant time. */
export function verifyAssetSignature(assetId: string, signature: string, secret: string): boolean {
  return timingSafeEqual(digest(signature), digest(signAssetId(assetId, secret)));
}

/** Absolute URL FreeSWITCH uses to fetch an uploaded prompt (served by the audio route). */
export function buildAudioUrl(baseUrl: string, assetId: string, secret: string): string {
  const base = baseUrl.replace(/\/+$/, "");
  return `${base}/api/internal/freeswitch/audio/${assetId}.wav?sig=${signAssetId(assetId, secret)}`;
}

/** Signature that lets FreeSWITCH play one voicemail without embedding credentials in URLs. */
export function signVoicemailId(messageId: string, secret: string): string {
  return createHmac("sha256", secret).update(`vm:${messageId}`).digest("hex").slice(0, 32);
}

/** Verifies a signature from `signVoicemailId` in constant time. */
export function verifyVoicemailSignature(
  messageId: string,
  signature: string,
  secret: string,
): boolean {
  return timingSafeEqual(digest(signature), digest(signVoicemailId(messageId, secret)));
}

/** Absolute URL FreeSWITCH uses to fetch a voicemail WAV during *98 playback. */
export function buildVoicemailUrl(baseUrl: string, messageId: string, secret: string): string {
  const base = baseUrl.replace(/\/+$/, "");
  return `${base}/api/internal/freeswitch/vm/${messageId}.wav?sig=${signVoicemailId(messageId, secret)}`;
}

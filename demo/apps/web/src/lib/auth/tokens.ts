import { createHash, randomBytes } from 'node:crypto';

/** Name of the cookie that carries the session token. */
export const SESSION_COOKIE = 'pbx_session';

/** Sessions expire after a week; every login creates a new one. */
export const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** Random token placed in the cookie. 256 bits, so it cannot be guessed. */
export function generateSessionToken(): string {
  return randomBytes(32).toString('base64url');
}

/**
 * The database stores only the hash of the token. Anyone who can read the `sessions` table
 * therefore cannot impersonate a logged-in user.
 */
export function hashSessionToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** Prefix of every customer API key. Course tools send `Authorization: Bearer pbx_live_...`. */
export const API_KEY_PREFIX = 'pbx_live_';

export function generateApiKey(): { token: string; prefix: string } {
  const token = `${API_KEY_PREFIX}${randomBytes(24).toString('base64url')}`;
  return { token, prefix: token.slice(0, 16) };
}

/** Same SHA-256 treatment as session cookies; the plain key is shown only once. */
export function hashApiKey(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

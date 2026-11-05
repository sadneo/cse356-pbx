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

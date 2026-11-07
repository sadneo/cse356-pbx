import { cookies } from 'next/headers';
import { and, eq, getDatabase, gt, sessions, users } from '@pbx/db';
import { SESSION_COOKIE, SESSION_TTL_MS, generateSessionToken, hashSessionToken } from './tokens';

export interface SessionUser {
  id: string;
  email: string;
  name: string;
}

export interface ActiveSession {
  /** Primary key of the sessions row (the hash of the cookie token). */
  id: string;
  tenantId: string | null;
  user: SessionUser;
}

function cookieOptions(expires: Date) {
  return {
    httpOnly: true,
    sameSite: 'lax' as const,
    // Plain HTTP is only used on localhost during development.
    secure: process.env.NODE_ENV === 'production',
    path: '/',
    expires,
  };
}

/** Creates a session row and sets the cookie. Only callable from server actions / route handlers. */
export async function createSession(userId: string, tenantId: string | null): Promise<void> {
  const token = generateSessionToken();
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS);
  await getDatabase()
    .insert(sessions)
    .values({ id: hashSessionToken(token), userId, tenantId, expiresAt });
  (await cookies()).set(SESSION_COOKIE, token, cookieOptions(expiresAt));
}

/** Looks up the session of the current request; returns null when logged out or expired. */
export async function readSession(): Promise<ActiveSession | null> {
  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  if (!token) return null;

  const [row] = await getDatabase()
    .select({
      id: sessions.id,
      tenantId: sessions.tenantId,
      user: { id: users.id, email: users.email, name: users.name },
    })
    .from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .where(and(eq(sessions.id, hashSessionToken(token)), gt(sessions.expiresAt, new Date())))
    .limit(1);
  return row ?? null;
}

/** Deletes the session row and the cookie (logout). */
export async function destroySession(): Promise<void> {
  const jar = await cookies();
  const token = jar.get(SESSION_COOKIE)?.value;
  if (token) {
    await getDatabase()
      .delete(sessions)
      .where(eq(sessions.id, hashSessionToken(token)));
  }
  jar.delete(SESSION_COOKIE);
}

/** Remembers which business the user is working on. */
export async function setSessionTenant(sessionId: string, tenantId: string): Promise<void> {
  await getDatabase().update(sessions).set({ tenantId }).where(eq(sessions.id, sessionId));
}

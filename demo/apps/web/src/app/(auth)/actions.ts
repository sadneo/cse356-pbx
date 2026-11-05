'use server';

import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { eq, getDatabase, hashPassword, memberships, users, verifyPassword } from '@pbx/db';
import { type ActionState, fail, invalid } from '@/lib/action-state';
import { createRateLimiter } from '@/lib/auth/rate-limit';
import { createSession, destroySession } from '@/lib/auth/session';
import { emailSchema, formString } from '@/lib/validation';
import { z } from 'zod';

// Ten attempts per quarter of an hour per address and per client; see `createRateLimiter`.
const loginLimiter = createRateLimiter({ max: 10, windowMs: 15 * 60 * 1000 });

/**
 * Hash that unknown email addresses are verified against, so a login attempt takes about the
 * same time whether or not the account exists.
 */
let dummyHash: Promise<string> | undefined;

async function clientAddress(): Promise<string> {
  const forwarded = (await headers()).get('x-forwarded-for');
  // Only the first hop is the client; later hops are proxies. Behind no proxy this header is
  // client-controlled, which is why logins are also limited per email address.
  return forwarded?.split(',')[0]?.trim() || 'unknown';
}

export async function loginAction(
  _previous: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const parsed = z
    .object({ email: emailSchema, password: z.string().min(1, 'Enter your password').max(200) })
    .safeParse({
      email: formString(formData, 'email'),
      password: formString(formData, 'password'),
    });
  if (!parsed.success) return invalid(parsed.error);

  const { email, password } = parsed.data;
  const address = await clientAddress();
  const blocked = [loginLimiter.hit(`ip:${address}`), loginLimiter.hit(`email:${email}`)].find(
    (result) => !result.allowed,
  );
  if (blocked) {
    return fail(
      `Too many attempts. Try again in ${Math.ceil(blocked.retryAfterSec / 60)} minute(s).`,
    );
  }

  const db = getDatabase();
  const [user] = await db.select().from(users).where(eq(users.email, email)).limit(1);
  dummyHash ??= hashPassword('not-a-real-password');
  const valid = await verifyPassword(password, user?.passwordHash ?? (await dummyHash));
  if (!user || !valid) return fail('Email or password is incorrect.');

  loginLimiter.reset(`email:${email}`);
  const [membership] = await db
    .select({ tenantId: memberships.tenantId })
    .from(memberships)
    .where(eq(memberships.userId, user.id))
    .limit(1);
  await createSession(user.id, membership?.tenantId ?? null);
  redirect('/dashboard');
}

export async function logoutAction(): Promise<void> {
  await destroySession();
  redirect('/login');
}

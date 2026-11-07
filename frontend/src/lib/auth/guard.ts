import { cache } from 'react';
import { redirect } from 'next/navigation';
import { eq, getDatabase, memberships, tenants } from '@pbx/db';
import type { Tenant } from '@pbx/db';
import { isPlatformAdmin } from '@/lib/env';
import { type SessionUser, readSession, setSessionTenant } from './session';

export { isPlatformAdmin };

export type MembershipRole = 'owner' | 'admin' | 'member';

export interface AuthContext {
  sessionId: string;
  user: SessionUser;
  /** All businesses the user belongs to. */
  tenants: { tenant: Tenant; role: MembershipRole }[];
  /** The business currently selected; null for a user who has none yet. */
  tenant: Tenant | null;
  role: MembershipRole | null;
}

/** Same as `AuthContext` for pages that only make sense inside a business. */
export interface TenantAuthContext extends AuthContext {
  tenant: Tenant;
  role: MembershipRole;
}

/** Owners and admins may change configuration; plain members can only look. */
export function canManage(role: MembershipRole | null): boolean {
  return role === 'owner' || role === 'admin';
}

/**
 * Loads the logged-in user with their businesses. Cached per request, so layouts, pages and
 * server actions can all call it without repeating queries.
 */
export const getAuth = cache(async (): Promise<AuthContext | null> => {
  const session = await readSession();
  if (!session) return null;

  const rows = await getDatabase()
    .select({ tenant: tenants, role: memberships.role })
    .from(memberships)
    .innerJoin(tenants, eq(tenants.id, memberships.tenantId))
    .where(eq(memberships.userId, session.user.id))
    .orderBy(tenants.name);

  // The selected business may have been removed or access revoked; fall back to the first one.
  const active = rows.find((row) => row.tenant.id === session.tenantId) ?? rows[0] ?? null;
  if (active && active.tenant.id !== session.tenantId) {
    await setSessionTenant(session.id, active.tenant.id);
  }

  return {
    sessionId: session.id,
    user: session.user,
    tenants: rows,
    tenant: active?.tenant ?? null,
    role: active?.role ?? null,
  };
});

/** For pages that need a login but not a business (onboarding). */
export async function requireUser(): Promise<AuthContext> {
  const auth = await getAuth();
  if (!auth) redirect('/login');
  return auth;
}

/** For everything inside the dashboard. */
export async function requireTenantAuth(): Promise<TenantAuthContext> {
  const auth = await requireUser();
  if (!auth.tenant || !auth.role) redirect('/onboarding');
  return { ...auth, tenant: auth.tenant, role: auth.role };
}

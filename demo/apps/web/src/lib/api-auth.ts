import { type TenantAuthContext, canManage, getAuth } from './auth/guard';

/**
 * Browsers send an Origin header with every cross-site POST. Comparing it with the Host the
 * request was addressed to blocks cross-site form posts and fetches, on top of SameSite=Lax cookies.
 */
export function isSameOrigin(origin: string | null, host: string | null): boolean {
  if (!origin || !host) return false;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

function json(body: unknown, status: number): Response {
  return Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
}

export interface ApiAuthOptions {
  /** Requires the owner or admin role (configuration changes). */
  manage?: boolean;
  /** Checks the Origin header; set for every request that changes data. */
  checkOrigin?: boolean;
}

/**
 * Authenticates a dashboard API request with the session cookie. Returns the context, or a ready
 * response (401/403) that the route handler must return as is.
 */
export async function authenticateApiRequest(
  request: Request,
  options: ApiAuthOptions = {},
): Promise<TenantAuthContext | Response> {
  if (options.checkOrigin) {
    const host = request.headers.get('x-forwarded-host') ?? request.headers.get('host');
    if (!isSameOrigin(request.headers.get('origin'), host)) {
      return json({ error: 'Cross-site request rejected' }, 403);
    }
  }

  const auth = await getAuth();
  if (!auth?.tenant || !auth.role) return json({ error: 'Not logged in' }, 401);
  if (options.manage && !canManage(auth.role)) {
    return json({ error: 'Only owners and admins can do this' }, 403);
  }
  return { ...auth, tenant: auth.tenant, role: auth.role };
}

export function apiError(message: string, status: number): Response {
  return json({ error: message }, status);
}

export function apiOk(body: unknown, status = 200): Response {
  return json(body, status);
}

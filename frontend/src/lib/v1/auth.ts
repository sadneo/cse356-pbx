import {
  type MembershipRole,
  type Tenant,
  and,
  apiKeys,
  eq,
  getDatabase,
  isNull,
  tenants,
} from "@pbx/db";
import { getAuth } from "@/lib/auth/guard";
import { API_KEY_PREFIX, hashApiKey } from "@/lib/auth/tokens";
import { forbidden } from "./errors";

export interface V1Actor {
  id: string;
  email: string;
  name: string;
}

export interface V1Auth {
  tenant: Tenant;
  role: MembershipRole;
  /** Present for cookie sessions and for API keys created by a user; null for a raw account key. */
  actor: V1Actor | null;
}

export function presentedApiKey(request: Request): string | null {
  const header = request.headers.get("authorization");
  if (header) {
    const match = /^Bearer\s+(\S+)/i.exec(header);
    if (match?.[1]) return match[1];
  }
  const key = request.headers.get("x-api-key");
  return key?.trim() || null;
}

export async function authenticateApiKey(token: string): Promise<V1Auth | null> {
  if (!token.startsWith(API_KEY_PREFIX)) return null;
  const db = getDatabase();
  const [row] = await db
    .select({ key: apiKeys, tenant: tenants })
    .from(apiKeys)
    .innerJoin(tenants, eq(tenants.id, apiKeys.tenantId))
    .where(and(eq(apiKeys.tokenHash, hashApiKey(token)), isNull(apiKeys.revokedAt)))
    .limit(1);
  if (!row) return null;

  await db.update(apiKeys).set({ lastUsedAt: new Date() }).where(eq(apiKeys.id, row.key.id));
  // An API key acts as an owner: course tools manage the whole account with one secret.
  return { tenant: row.tenant, role: "owner", actor: null };
}

async function authFromSession(): Promise<V1Auth | null> {
  const auth = await getAuth();
  if (!auth?.tenant || !auth.role) return null;
  return {
    tenant: auth.tenant,
    role: auth.role,
    actor: { id: auth.user.id, email: auth.user.email, name: auth.user.name },
  };
}

/** Resolves Bearer API key first, then the dashboard session cookie. */
export async function authenticateV1(request: Request): Promise<V1Auth | null> {
  const token = presentedApiKey(request);
  if (token) return authenticateApiKey(token);
  return authFromSession();
}

export function requireManage(auth: V1Auth): void {
  if (auth.role !== "owner" && auth.role !== "admin") {
    throw forbidden("Only owners and admins can change this.");
  }
}

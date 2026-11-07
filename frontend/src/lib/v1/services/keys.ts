import { and, apiKeys, eq, getDatabase, isNull } from "@pbx/db";
import { generateApiKey, hashApiKey } from "@/lib/auth/tokens";
import { iso } from "../serialize";
import { notFound } from "../errors";

/** Keys issued by POST /api/v1/tokens. A new login replaces the previous one. */
export const LOGIN_API_KEY_NAME = "login";

export function presentApiKey(row: typeof apiKeys.$inferSelect, token?: string) {
  return {
    id: row.id,
    name: row.name,
    prefix: row.prefix,
    /** Plain secret, only present immediately after creation. Store it; it cannot be recovered. */
    apiKey: token,
    lastUsedAt: iso(row.lastUsedAt),
    createdAt: iso(row.createdAt),
  };
}

export async function listApiKeys(tenantId: string) {
  const rows = await getDatabase()
    .select()
    .from(apiKeys)
    .where(and(eq(apiKeys.tenantId, tenantId), isNull(apiKeys.revokedAt)));
  return rows.map((row) => presentApiKey(row));
}

export async function createApiKey(tenantId: string, name: string) {
  const { token, prefix } = generateApiKey();
  const [row] = await getDatabase()
    .insert(apiKeys)
    .values({ tenantId, name, tokenHash: hashApiKey(token), prefix })
    .returning();
  if (!row) throw new Error("API key insert returned no row");
  return presentApiKey(row, token);
}

/** POST /tokens is a lost-key recovery: the new secret replaces any earlier login key. */
export async function createLoginApiKey(tenantId: string) {
  await getDatabase()
    .update(apiKeys)
    .set({ revokedAt: new Date() })
    .where(
      and(
        eq(apiKeys.tenantId, tenantId),
        eq(apiKeys.name, LOGIN_API_KEY_NAME),
        isNull(apiKeys.revokedAt),
      ),
    );
  return createApiKey(tenantId, LOGIN_API_KEY_NAME);
}

export async function revokeApiKey(tenantId: string, id: string): Promise<void> {
  const [row] = await getDatabase()
    .update(apiKeys)
    .set({ revokedAt: new Date() })
    .where(and(eq(apiKeys.id, id), eq(apiKeys.tenantId, tenantId), isNull(apiKeys.revokedAt)))
    .returning({ id: apiKeys.id });
  if (!row) throw notFound("Unknown API key");
}

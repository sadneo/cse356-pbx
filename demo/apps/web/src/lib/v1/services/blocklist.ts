import { and, callerBlocklist, count, desc, eq, getDatabase } from '@pbx/db';
import { pageOffset, toPaged, type ListPage, type Paged } from '@/lib/pagination';
import { isUniqueViolation } from '@/lib/db-errors';
import { phoneNumberSchema } from '@/lib/validation';
import { z } from 'zod';
import { conflict, notFound } from '../errors';
import { iso } from '../serialize';

export const addBlockSchema = z.object({ callerE164: phoneNumberSchema });

export function presentBlock(row: typeof callerBlocklist.$inferSelect) {
  return {
    id: row.id,
    callerE164: row.callerE164,
    createdAt: iso(row.createdAt),
  };
}

export async function listBlocklist(tenantId: string): Promise<ReturnType<typeof presentBlock>[]>;
export async function listBlocklist(
  tenantId: string,
  page: ListPage,
): Promise<Paged<ReturnType<typeof presentBlock>>>;
export async function listBlocklist(tenantId: string, page?: ListPage) {
  const db = getDatabase();
  const where = eq(callerBlocklist.tenantId, tenantId);
  if (!page) {
    const rows = await db.select().from(callerBlocklist).where(where);
    return rows.map(presentBlock);
  }
  const [[total], rows] = await Promise.all([
    db.select({ total: count() }).from(callerBlocklist).where(where),
    db
      .select()
      .from(callerBlocklist)
      .where(where)
      .orderBy(desc(callerBlocklist.createdAt))
      .limit(page.pageSize)
      .offset(pageOffset(page.page, page.pageSize)),
  ]);
  return toPaged(page, total?.total ?? 0, rows.map(presentBlock));
}

export async function addBlockedCaller(tenantId: string, callerE164: string) {
  try {
    const [row] = await getDatabase()
      .insert(callerBlocklist)
      .values({ tenantId, callerE164 })
      .returning();
    if (!row) throw new Error('Blocklist insert returned no row');
    return presentBlock(row);
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw conflict('That caller is already blocked.', { callerE164: 'Already listed' });
    }
    throw error;
  }
}

export async function removeBlockedCaller(tenantId: string, id: string): Promise<void> {
  const [row] = await getDatabase()
    .delete(callerBlocklist)
    .where(and(eq(callerBlocklist.id, id), eq(callerBlocklist.tenantId, tenantId)))
    .returning({ id: callerBlocklist.id });
  if (!row) throw notFound('Unknown blocklist entry');
}

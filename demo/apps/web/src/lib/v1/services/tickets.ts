import { and, desc, eq, getDatabase, tenants, tickets } from '@pbx/db';
import { z } from 'zod';
import { badRequest, notFound } from '../errors';
import { iso } from '../serialize';

export const createTicketSchema = z.object({
  subject: z.string().trim().min(1, 'Enter a subject').max(120),
  description: z.string().trim().min(1, 'Enter a description').max(4000),
});

export function presentTicket(row: typeof tickets.$inferSelect) {
  return {
    id: row.id,
    subject: row.subject,
    description: row.description,
    status: row.status,
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
    closedAt: iso(row.closedAt),
  };
}

export async function listTickets(tenantId: string, status?: 'open' | 'closed') {
  const db = getDatabase();
  const rows = status
    ? await db
        .select()
        .from(tickets)
        .where(and(eq(tickets.tenantId, tenantId), eq(tickets.status, status)))
        .orderBy(desc(tickets.createdAt))
    : await db
        .select()
        .from(tickets)
        .where(eq(tickets.tenantId, tenantId))
        .orderBy(desc(tickets.createdAt));
  return rows.map(presentTicket);
}

export async function getTicket(tenantId: string, id: string) {
  const [row] = await getDatabase()
    .select()
    .from(tickets)
    .where(and(eq(tickets.id, id), eq(tickets.tenantId, tenantId)))
    .limit(1);
  if (!row) throw notFound('Unknown ticket');
  return presentTicket(row);
}

export async function createTicket(
  tenantId: string,
  openedBy: string | null,
  input: z.infer<typeof createTicketSchema>,
) {
  const [row] = await getDatabase()
    .insert(tickets)
    .values({
      tenantId,
      openedBy,
      subject: input.subject,
      description: input.description,
    })
    .returning();
  if (!row) throw new Error('Ticket insert returned no row');
  return presentTicket(row);
}

/** Open tickets of every account, newest first, for the provider inbox. */
export async function listOpenTicketsForPlatform() {
  const rows = await getDatabase()
    .select({
      ticket: tickets,
      accountId: tenants.id,
      accountName: tenants.name,
    })
    .from(tickets)
    .innerJoin(tenants, eq(tenants.id, tickets.tenantId))
    .where(eq(tickets.status, 'open'))
    .orderBy(desc(tickets.createdAt));
  return rows.map((row) => ({
    ...presentTicket(row.ticket),
    accountId: row.accountId,
    accountName: row.accountName,
  }));
}

export async function closeTicket(tenantId: string, id: string) {
  const existing = await getTicket(tenantId, id);
  if (existing.status === 'closed') throw badRequest('This ticket is already closed.');
  const [row] = await getDatabase()
    .update(tickets)
    .set({ status: 'closed', closedAt: new Date(), updatedAt: new Date() })
    .where(and(eq(tickets.id, id), eq(tickets.tenantId, tenantId)))
    .returning();
  if (!row) throw notFound('Unknown ticket');
  return presentTicket(row);
}

import { and, desc, eq, isNotNull, isNull, sql, type SQL } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { ORPCError } from "@orpc/server";
import { ticketCursor, type ticketListInput } from "@pbx/contracts/api";
import { businesses, supportTickets as tickets, users } from "./schema.ts";

const fields = {
  id: tickets.id,
  businessId: tickets.businessId,
  businessName: businesses.name,
  openedBy: { id: users.id, name: users.name },
  subject: tickets.subject,
  createdAt: tickets.createdAt,
  closedAt: tickets.closedAt,
  closedByUserId: tickets.closedByUserId,
};
function publicTicket<T extends { createdAt: Date; closedAt: Date | null }>(row: T) {
  return {
    ...row,
    status: row.closedAt ? ("closed" as const) : ("open" as const),
    createdAt: row.createdAt.toISOString(),
    closedAt: row.closedAt?.toISOString() ?? null,
  };
}

// A null business scope is reserved for the authenticated operator router.
export async function listTickets(
  db: PostgresJsDatabase,
  input: ReturnType<typeof ticketListInput.parse>,
  businessId: string | null,
) {
  const filters: SQL[] = [];
  if (businessId !== null) filters.push(eq(tickets.businessId, businessId));
  if (input.status === "open") filters.push(isNull(tickets.closedAt));
  if (input.status === "closed") filters.push(isNotNull(tickets.closedAt));
  if (input.cursor) {
    try {
      const [date, cursorId] = ticketCursor.parse(
        JSON.parse(Buffer.from(input.cursor, "base64url").toString()),
      );
      filters.push(
        sql`(${tickets.createdAt}, ${tickets.id}) < (${date}::timestamptz, ${cursorId}::uuid)`,
      );
    } catch {
      throw new ORPCError("BAD_REQUEST", { message: "Invalid cursor" });
    }
  }
  const rows = await db
    .select(fields)
    .from(tickets)
    .innerJoin(users, eq(users.id, tickets.openedByUserId))
    .innerJoin(businesses, eq(businesses.id, tickets.businessId))
    .where(and(...filters))
    .orderBy(desc(tickets.createdAt), desc(tickets.id))
    .limit(input.limit + 1);
  const items = rows.slice(0, input.limit).map(publicTicket);
  const last = items.at(-1);
  return {
    items,
    nextCursor:
      rows.length > input.limit && last
        ? Buffer.from(JSON.stringify([last.createdAt, last.id])).toString("base64url")
        : null,
  };
}

export async function getTicket(
  db: PostgresJsDatabase,
  ticketId: string,
  businessId: string | null,
) {
  const [row] = await db
    .select({ ...fields, description: tickets.description })
    .from(tickets)
    .innerJoin(users, eq(users.id, tickets.openedByUserId))
    .innerJoin(businesses, eq(businesses.id, tickets.businessId))
    .where(
      and(
        eq(tickets.id, ticketId),
        businessId === null ? undefined : eq(tickets.businessId, businessId),
      ),
    );
  if (!row) throw new ORPCError("NOT_FOUND", { message: "Ticket not found" });
  return publicTicket(row);
}

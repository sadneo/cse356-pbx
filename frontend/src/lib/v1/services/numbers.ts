import { and, asc, count, eq, getDatabase, gt, isNull, ivrFlows, or, phoneNumbers } from "@pbx/db";
import { pageOffset, toPaged, type ListPage, type Paged } from "@/lib/pagination";
import { chargeNumberPurchase } from "@/lib/billing/engine";
import { DidwwRequestError } from "@/lib/didww/client";
import { getDidwwClient } from "@/lib/didww/config";
import { buyDidwwNumber, searchDidww, terminateDidwwNumber } from "@/lib/didww/provider";
import { listLocalStock, localStockById } from "@/lib/didww/stock";
import { isUniqueViolation } from "@/lib/db-errors";
import { phoneLabelSchema, phoneNumberSchema, uuidSchema } from "@/lib/validation";
import { z } from "zod";
import { ServiceError, badRequest, conflict, notFound } from "../errors";
import { iso } from "../serialize";

const optionalFlowId = z.string().uuid().nullable().optional();

export const createNumberSchema = z
  .object({
    e164: phoneNumberSchema.optional(),
    availableDidId: z.string().trim().min(1).max(80).optional(),
    skuId: z.string().trim().min(1).max(80).optional(),
    label: phoneLabelSchema.default(""),
    flowId: optionalFlowId,
    kind: z.enum(["local", "toll_free"]).default("local"),
  })
  .refine((value) => Boolean(value.e164 || value.availableDidId), {
    message: "Provide a number or an availableDidId from search.",
  });

export const updateNumberSchema = z.object({
  label: phoneLabelSchema.optional(),
  flowId: optionalFlowId,
});

export const searchNumbersSchema = z.object({
  country: z.string().trim().min(2).max(8).default("US"),
  areaCode: z.string().trim().max(8).optional(),
  kind: z.enum(["local", "toll_free"]).optional(),
});

function weekFromNow(): Date {
  return new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
}

function fromDidww(error: unknown): ServiceError {
  if (error instanceof DidwwRequestError) {
    if (error.status >= 400 && error.status < 500) return badRequest(error.message);
    return new ServiceError(502, "The DID provider could not complete that request.");
  }
  return new ServiceError(502, "The DID provider could not complete that request.");
}

export function presentNumber(row: typeof phoneNumbers.$inferSelect) {
  return {
    id: row.id,
    e164: row.e164,
    label: row.label,
    kind: row.kind,
    source: row.source,
    flowId: row.ivrFlowId,
    paidThrough: iso(row.paidThrough),
    releasedAt: iso(row.releasedAt),
    createdAt: iso(row.createdAt),
  };
}

function liveNumberFilter(tenantId: string) {
  return and(
    eq(phoneNumbers.tenantId, tenantId),
    or(isNull(phoneNumbers.releasedAt), gt(phoneNumbers.paidThrough, new Date())),
  );
}

async function flowBelongs(flowId: string, tenantId: string): Promise<boolean> {
  const [flow] = await getDatabase()
    .select({ id: ivrFlows.id })
    .from(ivrFlows)
    .where(and(eq(ivrFlows.id, flowId), eq(ivrFlows.tenantId, tenantId)))
    .limit(1);
  return Boolean(flow);
}

async function takenE164(): Promise<Set<string>> {
  const rows = await getDatabase().select({ e164: phoneNumbers.e164 }).from(phoneNumbers);
  return new Set(rows.map((row) => row.e164));
}

export async function listNumbers(tenantId: string): Promise<ReturnType<typeof presentNumber>[]>;
export async function listNumbers(
  tenantId: string,
  page: ListPage,
): Promise<Paged<ReturnType<typeof presentNumber>>>;
export async function listNumbers(tenantId: string, page?: ListPage) {
  const db = getDatabase();
  const where = liveNumberFilter(tenantId);
  if (!page) {
    const rows = await db.select().from(phoneNumbers).where(where);
    return rows.map(presentNumber);
  }
  const [[total], rows] = await Promise.all([
    db.select({ total: count() }).from(phoneNumbers).where(where),
    db
      .select()
      .from(phoneNumbers)
      .where(where)
      .orderBy(asc(phoneNumbers.e164))
      .limit(page.pageSize)
      .offset(pageOffset(page.page, page.pageSize)),
  ]);
  return toPaged(page, total?.total ?? 0, rows.map(presentNumber));
}

export async function searchAvailableNumbers(query: z.infer<typeof searchNumbersSchema>) {
  const taken = await takenE164();
  if (!getDidwwClient()) {
    return listLocalStock({
      country: query.country,
      areaCode: query.areaCode,
      kind: query.kind,
      taken,
    }).map((row) => ({
      id: row.id,
      e164: row.e164,
      kind: row.kind,
      country: row.country,
      region: row.region,
      city: row.city,
      areaCode: row.areaCode,
      skuId: row.skuId,
    }));
  }
  try {
    const rows = await searchDidww({
      country: query.country,
      areaCode: query.areaCode,
      kind: query.kind,
    });
    return rows.filter((row) => !taken.has(row.e164));
  } catch (error) {
    throw fromDidww(error);
  }
}

export async function createNumber(tenantId: string, input: z.infer<typeof createNumberSchema>) {
  if (input.flowId && !(await flowBelongs(input.flowId, tenantId))) {
    throw badRequest("Unknown call flow.", { flowId: "Unknown call flow" });
  }

  if (input.availableDidId) {
    return buyNumber(tenantId, input);
  }

  if (!input.e164) throw badRequest("Provide a number or an availableDidId from search.");
  return insertOwnedNumber(tenantId, {
    e164: input.e164,
    label: input.label,
    kind: input.kind,
    flowId: input.flowId ?? null,
    source: "dev",
    paidThrough: weekFromNow(),
  });
}

async function buyNumber(tenantId: string, input: z.infer<typeof createNumberSchema>) {
  const availableDidId = input.availableDidId ?? "";
  if (getDidwwClient()) {
    if (!input.skuId) throw badRequest("skuId from search is required to buy from the provider.");
    try {
      const bought = await buyDidwwNumber({ availableDidId, skuId: input.skuId });
      return insertOwnedNumber(tenantId, {
        e164: bought.e164,
        label: input.label,
        kind: input.kind,
        flowId: input.flowId ?? null,
        source: "didww",
        didwwDidId: bought.didId,
        didwwOrderId: bought.orderId,
        paidThrough: bought.expiresAt ?? weekFromNow(),
      });
    } catch (error) {
      throw fromDidww(error);
    }
  }

  const stock = localStockById(availableDidId);
  if (!stock) throw badRequest("That number is not in local stock.");
  return insertOwnedNumber(tenantId, {
    e164: stock.e164,
    label: input.label,
    kind: stock.kind,
    flowId: input.flowId ?? null,
    source: "dev",
    paidThrough: weekFromNow(),
  });
}

async function insertOwnedNumber(
  tenantId: string,
  input: {
    e164: string;
    label: string;
    kind: "local" | "toll_free";
    flowId: string | null;
    source: "dev" | "didww";
    didwwDidId?: string;
    didwwOrderId?: string;
    paidThrough: Date;
  },
) {
  try {
    const [row] = await getDatabase()
      .insert(phoneNumbers)
      .values({
        tenantId,
        e164: input.e164,
        label: input.label,
        kind: input.kind,
        source: input.source,
        didwwDidId: input.didwwDidId,
        didwwOrderId: input.didwwOrderId,
        ivrFlowId: input.flowId,
        paidThrough: input.paidThrough,
      })
      .returning();
    if (!row) throw new Error("Number insert returned no row");
    const paidThrough = await chargeNumberPurchase(tenantId, input.kind, input.e164);
    if (!paidThrough) return presentNumber(row);
    const [updated] = await getDatabase()
      .update(phoneNumbers)
      .set({ paidThrough })
      .where(eq(phoneNumbers.id, row.id))
      .returning();
    return presentNumber(updated ?? row);
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw conflict("This number is already registered on the platform.", {
        e164: "Already registered",
      });
    }
    throw error;
  }
}

export async function updateNumber(
  tenantId: string,
  id: string,
  input: z.infer<typeof updateNumberSchema>,
) {
  if (input.flowId && !(await flowBelongs(input.flowId, tenantId))) {
    throw badRequest("Unknown call flow.");
  }
  if (!uuidSchema.safeParse(id).success) throw notFound("Unknown number");
  const [row] = await getDatabase()
    .update(phoneNumbers)
    .set({
      ...(input.label !== undefined ? { label: input.label } : {}),
      ...(input.flowId !== undefined ? { ivrFlowId: input.flowId } : {}),
    })
    .where(and(eq(phoneNumbers.id, id), liveNumberFilter(tenantId)))
    .returning();
  if (!row) throw notFound("Unknown number");
  return presentNumber(row);
}

/**
 * Marks the number released. It keeps answering until paidThrough; DIDWW is told to terminate
 * so the provider drops it at the end of its cycle.
 */
export async function deleteNumber(tenantId: string, id: string): Promise<void> {
  const [row] = await getDatabase()
    .select()
    .from(phoneNumbers)
    .where(and(eq(phoneNumbers.id, id), eq(phoneNumbers.tenantId, tenantId)))
    .limit(1);
  if (!row) throw notFound("Unknown number");

  if (row.source === "didww" && row.didwwDidId) {
    try {
      await terminateDidwwNumber(row.didwwDidId);
    } catch (error) {
      throw fromDidww(error);
    }
  }

  const stillPaid = row.paidThrough && row.paidThrough.getTime() > Date.now();
  if (stillPaid) {
    await getDatabase()
      .update(phoneNumbers)
      .set({ releasedAt: new Date() })
      .where(eq(phoneNumbers.id, row.id));
    return;
  }
  await getDatabase().delete(phoneNumbers).where(eq(phoneNumbers.id, row.id));
}

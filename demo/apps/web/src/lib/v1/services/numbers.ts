import { and, eq, getDatabase, ivrFlows, phoneNumbers } from '@pbx/db';
import { isUniqueViolation } from '@/lib/db-errors';
import { phoneLabelSchema, phoneNumberSchema, uuidSchema } from '@/lib/validation';
import { z } from 'zod';
import { badRequest, conflict, notFound } from '../errors';
import { iso } from '../serialize';

const optionalFlowId = z.string().uuid().nullable().optional();

export const createNumberSchema = z.object({
  e164: phoneNumberSchema,
  label: phoneLabelSchema.default(''),
  flowId: optionalFlowId,
  kind: z.enum(['local', 'toll_free']).default('local'),
});

export const updateNumberSchema = z.object({
  label: phoneLabelSchema.optional(),
  flowId: optionalFlowId,
});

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

async function flowBelongs(flowId: string, tenantId: string): Promise<boolean> {
  const [flow] = await getDatabase()
    .select({ id: ivrFlows.id })
    .from(ivrFlows)
    .where(and(eq(ivrFlows.id, flowId), eq(ivrFlows.tenantId, tenantId)))
    .limit(1);
  return Boolean(flow);
}

export async function listNumbers(tenantId: string) {
  const rows = await getDatabase()
    .select()
    .from(phoneNumbers)
    .where(eq(phoneNumbers.tenantId, tenantId));
  return rows.map(presentNumber);
}

export async function createNumber(tenantId: string, input: z.infer<typeof createNumberSchema>) {
  if (input.flowId && !(await flowBelongs(input.flowId, tenantId))) {
    throw badRequest('Unknown call flow.', { flowId: 'Unknown call flow' });
  }
  try {
    const [row] = await getDatabase()
      .insert(phoneNumbers)
      .values({
        tenantId,
        e164: input.e164,
        label: input.label,
        kind: input.kind,
        source: 'dev',
        ivrFlowId: input.flowId ?? null,
      })
      .returning();
    if (!row) throw new Error('Number insert returned no row');
    return presentNumber(row);
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw conflict('This number is already registered on the platform.', {
        e164: 'Already registered',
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
    throw badRequest('Unknown call flow.');
  }
  if (!uuidSchema.safeParse(id).success) throw notFound('Unknown number');
  const [row] = await getDatabase()
    .update(phoneNumbers)
    .set({
      ...(input.label !== undefined ? { label: input.label } : {}),
      ...(input.flowId !== undefined ? { ivrFlowId: input.flowId } : {}),
    })
    .where(and(eq(phoneNumbers.id, id), eq(phoneNumbers.tenantId, tenantId)))
    .returning();
  if (!row) throw notFound('Unknown number');
  return presentNumber(row);
}

export async function deleteNumber(tenantId: string, id: string): Promise<void> {
  const [row] = await getDatabase()
    .delete(phoneNumbers)
    .where(and(eq(phoneNumbers.id, id), eq(phoneNumbers.tenantId, tenantId)))
    .returning({ id: phoneNumbers.id });
  if (!row) throw notFound('Unknown number');
}

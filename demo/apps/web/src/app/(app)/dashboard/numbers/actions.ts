'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { and, eq, getDatabase, ivrFlows, phoneNumbers } from '@pbx/db';
import { type ActionState, fail, invalid, succeed } from '@/lib/action-state';
import { runManagerAction } from '@/lib/actions';
import { isUniqueViolation } from '@/lib/db-errors';
import { formString, phoneLabelSchema, phoneNumberSchema, uuidSchema } from '@/lib/validation';

/** An empty select means "no flow"; anything else must be a flow of the same business. */
const optionalFlowId = z
  .string()
  .transform((value) => (value === '' ? null : value))
  .pipe(uuidSchema.nullable());

const createSchema = z.object({
  e164: phoneNumberSchema,
  label: phoneLabelSchema,
  flowId: optionalFlowId,
});

async function flowBelongsToTenant(flowId: string, tenantId: string): Promise<boolean> {
  const [flow] = await getDatabase()
    .select({ id: ivrFlows.id })
    .from(ivrFlows)
    .where(and(eq(ivrFlows.id, flowId), eq(ivrFlows.tenantId, tenantId)))
    .limit(1);
  return Boolean(flow);
}

export async function createNumberAction(
  _previous: ActionState,
  formData: FormData,
): Promise<ActionState> {
  return runManagerAction(async ({ tenant }) => {
    const parsed = createSchema.safeParse({
      e164: formString(formData, 'e164'),
      label: formString(formData, 'label'),
      flowId: formString(formData, 'flowId'),
    });
    if (!parsed.success) return invalid(parsed.error);
    if (parsed.data.flowId && !(await flowBelongsToTenant(parsed.data.flowId, tenant.id))) {
      return fail('Unknown call flow.', { flowId: 'Unknown call flow' });
    }

    try {
      await getDatabase().insert(phoneNumbers).values({
        tenantId: tenant.id,
        e164: parsed.data.e164,
        label: parsed.data.label,
        ivrFlowId: parsed.data.flowId,
      });
    } catch (error) {
      // Numbers are unique across all businesses because carriers deliver calls without a tenant.
      if (isUniqueViolation(error)) {
        return fail('This number is already registered on the platform.', {
          e164: 'Already registered',
        });
      }
      throw error;
    }
    revalidatePath('/dashboard/numbers');
    return succeed(`Number ${parsed.data.e164} added.`);
  });
}

const updateSchema = z.object({ id: uuidSchema, label: phoneLabelSchema, flowId: optionalFlowId });

export async function updateNumberAction(
  _previous: ActionState,
  formData: FormData,
): Promise<ActionState> {
  return runManagerAction(async ({ tenant }) => {
    const parsed = updateSchema.safeParse({
      id: formString(formData, 'id'),
      label: formString(formData, 'label'),
      flowId: formString(formData, 'flowId'),
    });
    if (!parsed.success) return invalid(parsed.error);
    if (parsed.data.flowId && !(await flowBelongsToTenant(parsed.data.flowId, tenant.id))) {
      return fail('Unknown call flow.');
    }

    await getDatabase()
      .update(phoneNumbers)
      .set({ label: parsed.data.label, ivrFlowId: parsed.data.flowId })
      .where(and(eq(phoneNumbers.id, parsed.data.id), eq(phoneNumbers.tenantId, tenant.id)));
    revalidatePath('/dashboard/numbers');
    return succeed('Saved.');
  });
}

export async function deleteNumberAction(
  _previous: ActionState,
  formData: FormData,
): Promise<ActionState> {
  return runManagerAction(async ({ tenant }) => {
    const id = uuidSchema.safeParse(formString(formData, 'id'));
    if (!id.success) return fail('Unknown number.');
    await getDatabase()
      .delete(phoneNumbers)
      .where(and(eq(phoneNumbers.id, id.data), eq(phoneNumbers.tenantId, tenant.id)));
    revalidatePath('/dashboard/numbers');
    return succeed('Number removed.');
  });
}

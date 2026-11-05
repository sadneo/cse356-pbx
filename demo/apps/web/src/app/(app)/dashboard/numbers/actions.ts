'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { type ActionState, fail, invalid, succeed } from '@/lib/action-state';
import { runManagerAction } from '@/lib/actions';
import { formString, uuidSchema } from '@/lib/validation';
import { ServiceError } from '@/lib/v1/errors';
import {
  createNumber,
  createNumberSchema,
  deleteNumber,
  updateNumber,
  updateNumberSchema,
} from '@/lib/v1/services/numbers';

function fromService(error: unknown): ActionState {
  if (error instanceof ServiceError) return fail(error.message, error.fields);
  throw error;
}

/** An empty select means "no flow". */
const optionalFlowId = z
  .string()
  .transform((value) => (value === '' ? null : value))
  .pipe(uuidSchema.nullable());

export async function createNumberAction(
  _previous: ActionState,
  formData: FormData,
): Promise<ActionState> {
  return runManagerAction(async ({ tenant }) => {
    const flowId = optionalFlowId.safeParse(formString(formData, 'flowId'));
    if (!flowId.success) return invalid(flowId.error);
    const parsed = createNumberSchema.safeParse({
      e164: formString(formData, 'e164'),
      label: formString(formData, 'label'),
      flowId: flowId.data,
    });
    if (!parsed.success) return invalid(parsed.error);
    try {
      const created = await createNumber(tenant.id, parsed.data);
      revalidatePath('/dashboard/numbers');
      return succeed(`Number ${created.e164} added.`);
    } catch (error) {
      return fromService(error);
    }
  });
}

export async function updateNumberAction(
  _previous: ActionState,
  formData: FormData,
): Promise<ActionState> {
  return runManagerAction(async ({ tenant }) => {
    const id = uuidSchema.safeParse(formString(formData, 'id'));
    if (!id.success) return fail('Unknown number.');
    const flowId = optionalFlowId.safeParse(formString(formData, 'flowId'));
    if (!flowId.success) return invalid(flowId.error);
    const parsed = updateNumberSchema.safeParse({
      label: formString(formData, 'label'),
      flowId: flowId.data,
    });
    if (!parsed.success) return invalid(parsed.error);
    try {
      await updateNumber(tenant.id, id.data, parsed.data);
      revalidatePath('/dashboard/numbers');
      return succeed('Saved.');
    } catch (error) {
      return fromService(error);
    }
  });
}

export async function buyNumberAction(
  _previous: ActionState,
  formData: FormData,
): Promise<ActionState> {
  return runManagerAction(async ({ tenant }) => {
    const flowId = optionalFlowId.safeParse(formString(formData, 'flowId'));
    if (!flowId.success) return invalid(flowId.error);
    const parsed = createNumberSchema.safeParse({
      availableDidId: formString(formData, 'availableDidId'),
      skuId: formString(formData, 'skuId') || undefined,
      label: formString(formData, 'label'),
      flowId: flowId.data,
      kind: formString(formData, 'kind') || 'local',
    });
    if (!parsed.success) return invalid(parsed.error);
    try {
      const created = await createNumber(tenant.id, parsed.data);
      revalidatePath('/dashboard/numbers');
      return succeed(`Number ${created.e164} added.`);
    } catch (error) {
      return fromService(error);
    }
  });
}

export async function deleteNumberAction(
  _previous: ActionState,
  formData: FormData,
): Promise<ActionState> {
  return runManagerAction(async ({ tenant }) => {
    const id = uuidSchema.safeParse(formString(formData, 'id'));
    if (!id.success) return fail('Unknown number.');
    try {
      await deleteNumber(tenant.id, id.data);
      revalidatePath('/dashboard/numbers');
      return succeed('Number removed.');
    } catch (error) {
      return fromService(error);
    }
  });
}

'use server';

import { revalidatePath } from 'next/cache';
import { type ActionState, fail, invalid, succeed } from '@/lib/action-state';
import { runManagerAction } from '@/lib/actions';
import { formString, uuidSchema } from '@/lib/validation';
import { ServiceError } from '@/lib/v1/errors';
import { addBlockSchema, addBlockedCaller, removeBlockedCaller } from '@/lib/v1/services/blocklist';

function fromService(error: unknown): ActionState {
  if (error instanceof ServiceError) return fail(error.message, error.fields);
  throw error;
}

export async function addBlockedCallerAction(
  _previous: ActionState,
  formData: FormData,
): Promise<ActionState> {
  return runManagerAction(async ({ tenant }) => {
    const parsed = addBlockSchema.safeParse({ callerE164: formString(formData, 'callerE164') });
    if (!parsed.success) return invalid(parsed.error);
    try {
      await addBlockedCaller(tenant.id, parsed.data.callerE164);
      revalidatePath('/dashboard/blocklist');
      return succeed(`${parsed.data.callerE164} is blocked.`);
    } catch (error) {
      return fromService(error);
    }
  });
}

export async function removeBlockedCallerAction(
  _previous: ActionState,
  formData: FormData,
): Promise<ActionState> {
  return runManagerAction(async ({ tenant }) => {
    const id = uuidSchema.safeParse(formString(formData, 'id'));
    if (!id.success) return fail('Unknown blocklist entry.');
    try {
      await removeBlockedCaller(tenant.id, id.data);
      revalidatePath('/dashboard/blocklist');
      return succeed('Caller unblocked.');
    } catch (error) {
      return fromService(error);
    }
  });
}

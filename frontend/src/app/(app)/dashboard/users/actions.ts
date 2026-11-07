'use server';

import { revalidatePath } from 'next/cache';
import { type ActionState, fail, invalid, succeed } from '@/lib/action-state';
import { runManagerAction } from '@/lib/actions';
import { formString } from '@/lib/validation';
import { ServiceError } from '@/lib/v1/errors';
import { addUser, addUserSchema } from '@/lib/v1/services/accounts';

function fromService(error: unknown): ActionState {
  if (error instanceof ServiceError) return fail(error.message, error.fields);
  throw error;
}

export async function addUserAction(
  _previous: ActionState,
  formData: FormData,
): Promise<ActionState> {
  return runManagerAction(async ({ tenant }) => {
    const parsed = addUserSchema.safeParse({
      name: formString(formData, 'name'),
      email: formString(formData, 'email'),
      password: formString(formData, 'password'),
      role: formString(formData, 'role') || 'member',
    });
    if (!parsed.success) return invalid(parsed.error);
    try {
      await addUser(tenant.id, parsed.data);
      revalidatePath('/dashboard/users');
      return succeed(`${parsed.data.email} can log in with the password you just set.`);
    } catch (error) {
      return fromService(error);
    }
  });
}

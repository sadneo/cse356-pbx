'use server';

import { revalidatePath } from 'next/cache';
import { type ActionState, fail, succeed } from '@/lib/action-state';
import { runManagerAction } from '@/lib/actions';
import { requireTenantAuth } from '@/lib/auth/guard';
import { formString, uuidSchema } from '@/lib/validation';
import { ServiceError } from '@/lib/v1/errors';
import { deleteVoicemail, setVoicemailRead } from '@/lib/v1/services/calls';

function fromService(error: unknown): ActionState {
  if (error instanceof ServiceError) return fail(error.message, error.fields);
  throw error;
}

/** Any member may mark messages as read; only owners and admins may delete them. */
export async function setVoicemailReadAction(
  _previous: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const { tenant } = await requireTenantAuth();
  const id = uuidSchema.safeParse(formString(formData, 'id'));
  if (!id.success) return fail('Unknown message.');

  try {
    await setVoicemailRead(tenant.id, id.data, formString(formData, 'read') === 'true');
  } catch (error) {
    return fromService(error);
  }
  revalidatePath('/dashboard/voicemail');
  // The unread counter in the sidebar lives in the layout.
  revalidatePath('/dashboard', 'layout');
  return succeed('Updated.');
}

export async function deleteVoicemailAction(
  _previous: ActionState,
  formData: FormData,
): Promise<ActionState> {
  return runManagerAction(async ({ tenant }) => {
    const id = uuidSchema.safeParse(formString(formData, 'id'));
    if (!id.success) return fail('Unknown message.');
    try {
      await deleteVoicemail(tenant.id, id.data);
      revalidatePath('/dashboard/voicemail');
      revalidatePath('/dashboard', 'layout');
      return succeed('Message deleted.');
    } catch (error) {
      return fromService(error);
    }
  });
}

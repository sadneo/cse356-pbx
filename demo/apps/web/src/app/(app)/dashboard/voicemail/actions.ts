'use server';

import { revalidatePath } from 'next/cache';
import { and, eq, getDatabase, voicemails } from '@pbx/db';
import { type ActionState, fail, succeed } from '@/lib/action-state';
import { runManagerAction } from '@/lib/actions';
import { requireTenantAuth } from '@/lib/auth/guard';
import { deleteObject } from '@/lib/storage';
import { formString, uuidSchema } from '@/lib/validation';

/** Any member may mark messages as read; only owners and admins may delete them. */
export async function setVoicemailReadAction(
  _previous: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const { tenant } = await requireTenantAuth();
  const id = uuidSchema.safeParse(formString(formData, 'id'));
  if (!id.success) return fail('Unknown message.');

  await getDatabase()
    .update(voicemails)
    .set({ isRead: formString(formData, 'read') === 'true' })
    .where(and(eq(voicemails.id, id.data), eq(voicemails.tenantId, tenant.id)));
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

    const db = getDatabase();
    const [message] = await db
      .select({ id: voicemails.id, objectKey: voicemails.objectKey })
      .from(voicemails)
      .where(and(eq(voicemails.id, id.data), eq(voicemails.tenantId, tenant.id)))
      .limit(1);
    if (!message) return fail('Unknown message.');

    await db.delete(voicemails).where(eq(voicemails.id, message.id));
    await deleteObject(message.objectKey);
    revalidatePath('/dashboard/voicemail');
    revalidatePath('/dashboard', 'layout');
    return succeed('Message deleted.');
  });
}

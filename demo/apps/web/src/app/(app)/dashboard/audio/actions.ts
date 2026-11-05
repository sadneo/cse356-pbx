'use server';

import { revalidatePath } from 'next/cache';
import { and, audioAssets, eq, getDatabase } from '@pbx/db';
import { collectAssetIds } from '@pbx/ivr';
import { type ActionState, fail, succeed } from '@/lib/action-state';
import { runManagerAction } from '@/lib/actions';
import { flowNamesUsing, loadActiveDefinitions } from '@/lib/flow-usage';
import { deleteObject } from '@/lib/storage';
import { formString, uuidSchema } from '@/lib/validation';

export async function deleteAudioAction(
  _previous: ActionState,
  formData: FormData,
): Promise<ActionState> {
  return runManagerAction(async ({ tenant }) => {
    const id = uuidSchema.safeParse(formString(formData, 'id'));
    if (!id.success) return fail('Unknown recording.');

    const db = getDatabase();
    const [asset] = await db
      .select()
      .from(audioAssets)
      .where(and(eq(audioAssets.id, id.data), eq(audioAssets.tenantId, tenant.id)))
      .limit(1);
    if (!asset) return fail('Unknown recording.');

    // A flow that plays a deleted file would be silent, so the file must be unlinked first.
    const usedBy = flowNamesUsing(await loadActiveDefinitions(db, tenant.id), (definition) =>
      collectAssetIds(definition).includes(asset.id),
    );
    if (usedBy.length > 0) {
      return fail(`"${asset.name}" is played by: ${usedBy.join(', ')}. Change the flow first.`);
    }

    await db.delete(audioAssets).where(eq(audioAssets.id, asset.id));
    await deleteObject(asset.objectKey);
    revalidatePath('/dashboard/audio');
    return succeed('Recording deleted.');
  });
}

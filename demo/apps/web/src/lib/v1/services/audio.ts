import { and, audioAssets, eq, getDatabase } from '@pbx/db';
import { collectAssetIds } from '@pbx/ivr';
import { storeUploadedAudio } from '@/lib/audio-assets';
import { flowNamesUsing, loadActiveDefinitions } from '@/lib/flow-usage';
import { deleteObject, getObject } from '@/lib/storage';
import { ServiceError, badRequest, notFound } from '../errors';
import { iso } from '../serialize';

export function presentAudio(row: typeof audioAssets.$inferSelect) {
  return {
    id: row.id,
    name: row.name,
    sizeBytes: row.sizeBytes,
    durationMs: row.durationMs,
    createdAt: iso(row.createdAt),
    audioUrl: `/api/v1/audio/${row.id}/audio`,
  };
}

export async function listAudio(tenantId: string) {
  const rows = await getDatabase()
    .select()
    .from(audioAssets)
    .where(eq(audioAssets.tenantId, tenantId));
  return rows.map(presentAudio);
}

export async function uploadAudio(tenantId: string, name: string, bytes: Uint8Array) {
  const trimmed = name.trim().slice(0, 80);
  if (!trimmed) throw badRequest('Enter a name for the recording.', { name: 'Required' });
  const result = await storeUploadedAudio({ tenantId, name: trimmed, bytes });
  if (!result.ok) throw new ServiceError(result.status, result.error);
  return presentAudio(result.asset);
}

export async function deleteAudio(tenantId: string, id: string): Promise<void> {
  const db = getDatabase();
  const [asset] = await db
    .select()
    .from(audioAssets)
    .where(and(eq(audioAssets.id, id), eq(audioAssets.tenantId, tenantId)))
    .limit(1);
  if (!asset) throw notFound('Unknown recording');

  const usedBy = flowNamesUsing(await loadActiveDefinitions(db, tenantId), (definition) =>
    collectAssetIds(definition).includes(asset.id),
  );
  if (usedBy.length > 0) {
    throw badRequest(`"${asset.name}" is played by: ${usedBy.join(', ')}. Change the flow first.`);
  }

  await db.delete(audioAssets).where(eq(audioAssets.id, asset.id));
  await deleteObject(asset.objectKey);
}

export async function audioFile(tenantId: string, id: string) {
  const [asset] = await getDatabase()
    .select({ objectKey: audioAssets.objectKey })
    .from(audioAssets)
    .where(and(eq(audioAssets.id, id), eq(audioAssets.tenantId, tenantId)))
    .limit(1);
  if (!asset) throw notFound('Unknown recording');
  const object = await getObject(asset.objectKey);
  if (!object) throw notFound('Unknown recording');
  return object;
}

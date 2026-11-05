import {
  and,
  buildSipCredentialHashes,
  eq,
  extensions,
  generateSipPassword,
  getDatabase,
  sipUsernameFor,
} from '@pbx/db';
import { collectExtensionNumbers } from '@pbx/ivr';
import { isUniqueViolation } from '@/lib/db-errors';
import { flowNamesUsing, loadActiveDefinitions } from '@/lib/flow-usage';
import { displayNameSchema, extensionNumberSchema } from '@/lib/validation';
import { z } from 'zod';
import { badRequest, conflict, notFound } from '../errors';
import { iso } from '../serialize';

export const createExtensionSchema = z.object({
  number: extensionNumberSchema,
  displayName: displayNameSchema,
});

export const updateExtensionSchema = z.object({
  displayName: displayNameSchema.optional(),
  enabled: z.boolean().optional(),
  voicemailEnabled: z.boolean().optional(),
  forwardMode: z.enum(['none', 'always', 'busy', 'no_answer']).optional(),
  forwardTargetKind: z.enum(['extension', 'external']).nullable().optional(),
  forwardTarget: z.string().trim().max(20).nullable().optional(),
});

export function presentExtension(
  row: typeof extensions.$inferSelect,
  secrets?: { sipPassword?: string },
) {
  return {
    id: row.id,
    number: row.number,
    displayName: row.displayName,
    sipUsername: row.sipUsername,
    sipPassword: secrets?.sipPassword,
    voicemailEnabled: row.voicemailEnabled,
    forwardMode: row.forwardMode,
    forwardTargetKind: row.forwardTargetKind,
    forwardTarget: row.forwardTarget,
    enabled: row.enabled,
    createdAt: iso(row.createdAt),
  };
}

export async function listExtensions(tenantId: string) {
  const rows = await getDatabase()
    .select()
    .from(extensions)
    .where(eq(extensions.tenantId, tenantId));
  return rows.map((row) => presentExtension(row));
}

async function getOwned(tenantId: string, id: string) {
  const [row] = await getDatabase()
    .select()
    .from(extensions)
    .where(and(eq(extensions.id, id), eq(extensions.tenantId, tenantId)))
    .limit(1);
  if (!row) throw notFound('Unknown extension');
  return row;
}

export async function createExtension(
  tenant: { id: string; slug: string; sipDomain: string },
  input: z.infer<typeof createExtensionSchema>,
) {
  const password = generateSipPassword();
  const sipUsername = sipUsernameFor(tenant.slug, input.number);
  try {
    const [row] = await getDatabase()
      .insert(extensions)
      .values({
        tenantId: tenant.id,
        number: input.number,
        sipUsername,
        displayName: input.displayName,
        ...buildSipCredentialHashes({
          username: sipUsername,
          domain: tenant.sipDomain,
          password,
        }),
      })
      .returning();
    if (!row) throw new Error('Extension insert returned no row');
    return presentExtension(row, { sipPassword: password });
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw conflict(`Extension ${input.number} already exists.`, { number: 'Already in use' });
    }
    throw error;
  }
}

export async function updateExtension(
  tenantId: string,
  id: string,
  input: z.infer<typeof updateExtensionSchema>,
) {
  await getOwned(tenantId, id);
  const [row] = await getDatabase()
    .update(extensions)
    .set({
      ...(input.displayName !== undefined ? { displayName: input.displayName } : {}),
      ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
      ...(input.voicemailEnabled !== undefined ? { voicemailEnabled: input.voicemailEnabled } : {}),
      ...(input.forwardMode !== undefined ? { forwardMode: input.forwardMode } : {}),
      ...(input.forwardTargetKind !== undefined
        ? { forwardTargetKind: input.forwardTargetKind }
        : {}),
      ...(input.forwardTarget !== undefined ? { forwardTarget: input.forwardTarget } : {}),
    })
    .where(and(eq(extensions.id, id), eq(extensions.tenantId, tenantId)))
    .returning();
  if (!row) throw notFound('Unknown extension');
  return presentExtension(row);
}

export async function resetExtensionPassword(
  tenant: { id: string; sipDomain: string },
  id: string,
) {
  const extension = await getOwned(tenant.id, id);
  const password = generateSipPassword();
  await getDatabase()
    .update(extensions)
    .set(
      buildSipCredentialHashes({
        username: extension.sipUsername,
        domain: tenant.sipDomain,
        password,
      }),
    )
    .where(eq(extensions.id, extension.id));
  return presentExtension(extension, { sipPassword: password });
}

export async function deleteExtension(tenantId: string, id: string): Promise<void> {
  const extension = await getOwned(tenantId, id);
  const usedBy = flowNamesUsing(
    await loadActiveDefinitions(getDatabase(), tenantId),
    (definition) => collectExtensionNumbers(definition).includes(extension.number),
  );
  if (usedBy.length > 0) {
    throw badRequest(
      `Extension ${extension.number} is used by: ${usedBy.join(', ')}. Change the flow first.`,
    );
  }
  await getDatabase().delete(extensions).where(eq(extensions.id, extension.id));
}

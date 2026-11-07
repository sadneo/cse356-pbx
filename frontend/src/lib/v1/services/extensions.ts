import {
  and,
  asc,
  buildSipCredentialHashes,
  count,
  eq,
  extensionRingNumbers,
  extensions,
  generateSipPassword,
  getDatabase,
  inArray,
  sipUsernameFor,
} from '@pbx/db';
import { pageOffset, toPaged, type ListPage, type Paged } from '@/lib/pagination';
import { collectExtensionNumbers } from '@pbx/ivr';
import { chargeExtraExtensionIfNeeded } from '@/lib/billing/engine';
import { isUniqueViolation } from '@/lib/db-errors';
import { flowNamesUsing, loadActiveDefinitions } from '@/lib/flow-usage';
import { displayNameSchema, extensionNumberSchema, phoneNumberSchema } from '@/lib/validation';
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
  ringNumbers: z.array(phoneNumberSchema).max(8).optional(),
});

export function presentExtension(
  row: typeof extensions.$inferSelect,
  extras: { sipPassword?: string; ringNumbers?: string[] } = {},
) {
  return {
    id: row.id,
    number: row.number,
    displayName: row.displayName,
    sipUsername: row.sipUsername,
    sipPassword: extras.sipPassword,
    voicemailEnabled: row.voicemailEnabled,
    forwardMode: row.forwardMode,
    forwardTargetKind: row.forwardTargetKind,
    forwardTarget: row.forwardTarget,
    ringNumbers: extras.ringNumbers ?? [],
    enabled: row.enabled,
    createdAt: iso(row.createdAt),
  };
}

async function ringNumbersByExtension(ids: string[]): Promise<Map<string, string[]>> {
  const map = new Map<string, string[]>();
  if (ids.length === 0) return map;
  const rows = await getDatabase()
    .select({
      extensionId: extensionRingNumbers.extensionId,
      e164: extensionRingNumbers.e164,
    })
    .from(extensionRingNumbers)
    .where(inArray(extensionRingNumbers.extensionId, ids));
  for (const row of rows) {
    const list = map.get(row.extensionId) ?? [];
    list.push(row.e164);
    map.set(row.extensionId, list);
  }
  return map;
}

export async function listExtensions(
  tenantId: string,
): Promise<ReturnType<typeof presentExtension>[]>;
export async function listExtensions(
  tenantId: string,
  page: ListPage,
): Promise<Paged<ReturnType<typeof presentExtension>>>;
export async function listExtensions(tenantId: string, page?: ListPage) {
  const db = getDatabase();
  const where = eq(extensions.tenantId, tenantId);
  const rows = page
    ? await db
        .select()
        .from(extensions)
        .where(where)
        .orderBy(asc(extensions.number))
        .limit(page.pageSize)
        .offset(pageOffset(page.page, page.pageSize))
    : await db.select().from(extensions).where(where).orderBy(asc(extensions.number));
  const rings = await ringNumbersByExtension(rows.map((row) => row.id));
  const presented = rows.map((row) =>
    presentExtension(row, { ringNumbers: rings.get(row.id) ?? [] }),
  );
  if (!page) return presented;
  const [total] = await db.select({ total: count() }).from(extensions).where(where);
  return toPaged(page, total?.total ?? 0, presented);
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

async function resolveForward(
  tenantId: string,
  extension: typeof extensions.$inferSelect,
  input: z.infer<typeof updateExtensionSchema>,
) {
  const touching =
    input.forwardMode !== undefined ||
    input.forwardTargetKind !== undefined ||
    input.forwardTarget !== undefined;
  if (!touching) return {};

  const mode = input.forwardMode ?? extension.forwardMode;
  if (mode === 'none') {
    return { forwardMode: 'none' as const, forwardTargetKind: null, forwardTarget: null };
  }

  const kind =
    input.forwardTargetKind === undefined ? extension.forwardTargetKind : input.forwardTargetKind;
  const raw = input.forwardTarget === undefined ? extension.forwardTarget : input.forwardTarget;
  if (!kind || !raw) {
    throw badRequest('Forwarding needs a destination.', {
      forwardTarget: 'Enter an extension or an external number',
    });
  }
  if (kind === 'extension') {
    const parsed = extensionNumberSchema.safeParse(raw);
    if (!parsed.success) {
      throw badRequest('Forwarding target must be an extension number.', {
        forwardTarget: 'Use 2 to 6 digits',
      });
    }
    if (parsed.data === extension.number) {
      throw badRequest('An extension cannot forward to itself.', {
        forwardTarget: 'Choose a different extension',
      });
    }
    const [target] = await getDatabase()
      .select({ id: extensions.id })
      .from(extensions)
      .where(and(eq(extensions.tenantId, tenantId), eq(extensions.number, parsed.data)))
      .limit(1);
    if (!target) {
      throw badRequest(`Extension ${parsed.data} does not exist.`, {
        forwardTarget: 'Unknown extension',
      });
    }
    return { forwardMode: mode, forwardTargetKind: kind, forwardTarget: parsed.data };
  }

  const parsed = phoneNumberSchema.safeParse(raw);
  if (!parsed.success) {
    throw badRequest('Forwarding target must be an E.164 number.', {
      forwardTarget: 'Enter 7 to 15 digits, for example +1 555 123 4567',
    });
  }
  return { forwardMode: mode, forwardTargetKind: kind, forwardTarget: parsed.data };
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
    await chargeExtraExtensionIfNeeded(tenant.id);
    return presentExtension(row, { sipPassword: password, ringNumbers: [] });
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
  const existing = await getOwned(tenantId, id);
  const forward = await resolveForward(tenantId, existing, input);
  const db = getDatabase();
  const [row] = await db
    .update(extensions)
    .set({
      ...(input.displayName !== undefined ? { displayName: input.displayName } : {}),
      ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
      ...(input.voicemailEnabled !== undefined ? { voicemailEnabled: input.voicemailEnabled } : {}),
      ...forward,
    })
    .where(and(eq(extensions.id, id), eq(extensions.tenantId, tenantId)))
    .returning();
  if (!row) throw notFound('Unknown extension');

  if (input.ringNumbers !== undefined) {
    const unique = [...new Set(input.ringNumbers)];
    await db.delete(extensionRingNumbers).where(eq(extensionRingNumbers.extensionId, row.id));
    if (unique.length > 0) {
      await db
        .insert(extensionRingNumbers)
        .values(unique.map((e164) => ({ extensionId: row.id, e164 })));
    }
  }

  const rings = await ringNumbersByExtension([row.id]);
  return presentExtension(row, { ringNumbers: rings.get(row.id) ?? [] });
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
  const rings = await ringNumbersByExtension([extension.id]);
  return presentExtension(extension, {
    sipPassword: password,
    ringNumbers: rings.get(extension.id) ?? [],
  });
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

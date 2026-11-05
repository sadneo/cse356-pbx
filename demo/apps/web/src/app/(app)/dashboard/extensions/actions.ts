'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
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
import { type ActionState, fail, invalid, succeed } from '@/lib/action-state';
import { runManagerAction } from '@/lib/actions';
import { isUniqueViolation } from '@/lib/db-errors';
import { flowNamesUsing, loadActiveDefinitions } from '@/lib/flow-usage';
import { displayNameSchema, extensionNumberSchema, formString, uuidSchema } from '@/lib/validation';

const createSchema = z.object({ number: extensionNumberSchema, displayName: displayNameSchema });

export async function createExtensionAction(
  _previous: ActionState,
  formData: FormData,
): Promise<ActionState> {
  return runManagerAction(async ({ tenant }) => {
    const parsed = createSchema.safeParse({
      number: formString(formData, 'number'),
      displayName: formString(formData, 'displayName'),
    });
    if (!parsed.success) return invalid(parsed.error);

    // The digest hashes bind the password to the tenant's SIP domain; the plain password is
    // returned once and never stored.
    const password = generateSipPassword();
    const sipUsername = sipUsernameFor(tenant.slug, parsed.data.number);
    try {
      await getDatabase()
        .insert(extensions)
        .values({
          tenantId: tenant.id,
          number: parsed.data.number,
          sipUsername,
          displayName: parsed.data.displayName,
          ...buildSipCredentialHashes({
            username: sipUsername,
            domain: tenant.sipDomain,
            password,
          }),
        });
    } catch (error) {
      if (isUniqueViolation(error)) {
        return fail(`Extension ${parsed.data.number} already exists.`, {
          number: 'Already in use',
        });
      }
      throw error;
    }
    revalidatePath('/dashboard/extensions');
    return succeed(`Extension ${parsed.data.number} created.`, {
      secret: { label: `SIP password for extension ${parsed.data.number}`, value: password },
    });
  });
}

export async function resetExtensionPasswordAction(
  _previous: ActionState,
  formData: FormData,
): Promise<ActionState> {
  return runManagerAction(async ({ tenant }) => {
    const id = uuidSchema.safeParse(formString(formData, 'id'));
    if (!id.success) return fail('Unknown extension.');

    const db = getDatabase();
    const [extension] = await db
      .select()
      .from(extensions)
      .where(and(eq(extensions.id, id.data), eq(extensions.tenantId, tenant.id)))
      .limit(1);
    if (!extension) return fail('Unknown extension.');

    const password = generateSipPassword();
    await db
      .update(extensions)
      .set(
        buildSipCredentialHashes({
          username: extension.sipUsername,
          domain: tenant.sipDomain,
          password,
        }),
      )
      .where(eq(extensions.id, extension.id));
    revalidatePath('/dashboard/extensions');
    return succeed('Password changed. Phones using the old password must be updated.', {
      secret: { label: `New SIP password for extension ${extension.number}`, value: password },
    });
  });
}

export async function setExtensionEnabledAction(
  _previous: ActionState,
  formData: FormData,
): Promise<ActionState> {
  return runManagerAction(async ({ tenant }) => {
    const id = uuidSchema.safeParse(formString(formData, 'id'));
    if (!id.success) return fail('Unknown extension.');
    const enabled = formString(formData, 'enabled') === 'true';

    await getDatabase()
      .update(extensions)
      .set({ enabled })
      .where(and(eq(extensions.id, id.data), eq(extensions.tenantId, tenant.id)));
    revalidatePath('/dashboard/extensions');
    return succeed(enabled ? 'Extension enabled.' : 'Extension disabled.');
  });
}

export async function deleteExtensionAction(
  _previous: ActionState,
  formData: FormData,
): Promise<ActionState> {
  return runManagerAction(async ({ tenant }) => {
    const id = uuidSchema.safeParse(formString(formData, 'id'));
    if (!id.success) return fail('Unknown extension.');

    const db = getDatabase();
    const [extension] = await db
      .select()
      .from(extensions)
      .where(and(eq(extensions.id, id.data), eq(extensions.tenantId, tenant.id)))
      .limit(1);
    if (!extension) return fail('Unknown extension.');

    // Deleting an extension that a call flow rings would leave callers with a dead end.
    const usedBy = flowNamesUsing(await loadActiveDefinitions(db, tenant.id), (definition) =>
      collectExtensionNumbers(definition).includes(extension.number),
    );
    if (usedBy.length > 0) {
      return fail(
        `Extension ${extension.number} is used by: ${usedBy.join(', ')}. Change the flow first.`,
      );
    }

    await db.delete(extensions).where(eq(extensions.id, extension.id));
    revalidatePath('/dashboard/extensions');
    return succeed('Extension deleted.');
  });
}

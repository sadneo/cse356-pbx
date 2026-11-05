'use server';

import { revalidatePath } from 'next/cache';
import { type ActionState, fail, invalid, succeed } from '@/lib/action-state';
import { runManagerAction } from '@/lib/actions';
import { formString, uuidSchema } from '@/lib/validation';
import { ServiceError } from '@/lib/v1/errors';
import {
  createExtension,
  createExtensionSchema,
  deleteExtension,
  resetExtensionPassword,
  updateExtension,
  updateExtensionSchema,
} from '@/lib/v1/services/extensions';

function fromService(error: unknown): ActionState {
  if (error instanceof ServiceError) return fail(error.message, error.fields);
  throw error;
}

export async function createExtensionAction(
  _previous: ActionState,
  formData: FormData,
): Promise<ActionState> {
  return runManagerAction(async ({ tenant }) => {
    const parsed = createExtensionSchema.safeParse({
      number: formString(formData, 'number'),
      displayName: formString(formData, 'displayName'),
    });
    if (!parsed.success) return invalid(parsed.error);
    try {
      const created = await createExtension(tenant, parsed.data);
      revalidatePath('/dashboard/extensions');
      return succeed(`Extension ${created.number} created.`, {
        secret: {
          label: `SIP password for extension ${created.number}`,
          value: created.sipPassword ?? '',
        },
      });
    } catch (error) {
      return fromService(error);
    }
  });
}

export async function resetExtensionPasswordAction(
  _previous: ActionState,
  formData: FormData,
): Promise<ActionState> {
  return runManagerAction(async ({ tenant }) => {
    const id = uuidSchema.safeParse(formString(formData, 'id'));
    if (!id.success) return fail('Unknown extension.');
    try {
      const updated = await resetExtensionPassword(tenant, id.data);
      revalidatePath('/dashboard/extensions');
      return succeed('Password changed. Phones using the old password must be updated.', {
        secret: {
          label: `New SIP password for extension ${updated.number}`,
          value: updated.sipPassword ?? '',
        },
      });
    } catch (error) {
      return fromService(error);
    }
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
    try {
      await updateExtension(tenant.id, id.data, { enabled });
      revalidatePath('/dashboard/extensions');
      return succeed(enabled ? 'Extension enabled.' : 'Extension disabled.');
    } catch (error) {
      return fromService(error);
    }
  });
}

export async function updateCallHandlingAction(
  _previous: ActionState,
  formData: FormData,
): Promise<ActionState> {
  return runManagerAction(async ({ tenant }) => {
    const id = uuidSchema.safeParse(formString(formData, 'id'));
    if (!id.success) return fail('Unknown extension.');
    const ringNumbers = formString(formData, 'ringNumbers')
      .split(/[\s,]+/)
      .map((value) => value.trim())
      .filter(Boolean);
    const parsed = updateExtensionSchema.safeParse({
      voicemailEnabled: formString(formData, 'voicemailEnabled') === 'true',
      forwardMode: formString(formData, 'forwardMode'),
      forwardTargetKind: formString(formData, 'forwardTargetKind') || null,
      forwardTarget: formString(formData, 'forwardTarget') || null,
      ringNumbers,
    });
    if (!parsed.success) return invalid(parsed.error);
    try {
      await updateExtension(tenant.id, id.data, parsed.data);
      revalidatePath('/dashboard/extensions');
      return succeed('Call handling saved.');
    } catch (error) {
      return fromService(error);
    }
  });
}

export async function deleteExtensionAction(
  _previous: ActionState,
  formData: FormData,
): Promise<ActionState> {
  return runManagerAction(async ({ tenant }) => {
    const id = uuidSchema.safeParse(formString(formData, 'id'));
    if (!id.success) return fail('Unknown extension.');
    try {
      await deleteExtension(tenant.id, id.data);
      revalidatePath('/dashboard/extensions');
      return succeed('Extension deleted.');
    } catch (error) {
      return fromService(error);
    }
  });
}

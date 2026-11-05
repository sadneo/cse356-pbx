'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { eq, getDatabase, tenants } from '@pbx/db';
import { type ActionState, fail, invalid, succeed } from '@/lib/action-state';
import { runManagerAction } from '@/lib/actions';
import { businessNameSchema, formString, timezoneSchema, uuidSchema } from '@/lib/validation';
import { ServiceError } from '@/lib/v1/errors';
import {
  createSetupIntent,
  deletePaymentMethod,
  savePaymentMethod,
} from '@/lib/v1/services/billing';
import { updateAccount } from '@/lib/v1/services/accounts';

const schema = z.object({ name: businessNameSchema, timezone: timezoneSchema });

function fromService(error: unknown): ActionState {
  if (error instanceof ServiceError) return fail(error.message, error.fields);
  throw error;
}

/** The SIP domain is never changed here: extension passwords are bound to it. */
export async function updateBusinessAction(
  _previous: ActionState,
  formData: FormData,
): Promise<ActionState> {
  return runManagerAction(async ({ tenant }) => {
    const parsed = schema.safeParse({
      name: formString(formData, 'name'),
      timezone: formString(formData, 'timezone'),
    });
    if (!parsed.success) return invalid(parsed.error);

    await getDatabase()
      .update(tenants)
      .set({ name: parsed.data.name, timezone: parsed.data.timezone, updatedAt: new Date() })
      .where(eq(tenants.id, tenant.id));
    revalidatePath('/dashboard', 'layout');
    return succeed('Saved. Opening hours inside call flows keep their own time zone.');
  });
}

export async function updateAddonsAction(
  _previous: ActionState,
  formData: FormData,
): Promise<ActionState> {
  return runManagerAction(async ({ tenant }) => {
    try {
      await updateAccount(tenant.id, {
        internationalCalling: formString(formData, 'internationalCalling') === 'true',
        callRecording: formString(formData, 'callRecording') === 'true',
      });
      revalidatePath('/dashboard', 'layout');
      return succeed('Add-ons saved.');
    } catch (error) {
      return fromService(error);
    }
  });
}

export async function beginAddCardAction(): Promise<ActionState> {
  return runManagerAction(async ({ tenant }) => {
    try {
      const intent = await createSetupIntent(tenant.id);
      return succeed('Enter the new card.', {
        setupIntentClientSecret: intent.setupIntentClientSecret,
      });
    } catch (error) {
      return fromService(error);
    }
  });
}

export async function attachSettingsCardAction(setupIntentId: string): Promise<ActionState> {
  return runManagerAction(async ({ tenant }) => {
    try {
      await savePaymentMethod(tenant.id, setupIntentId);
      revalidatePath('/dashboard/settings');
      return succeed('Card saved.');
    } catch (error) {
      return fromService(error);
    }
  });
}

export async function deleteCardAction(
  _previous: ActionState,
  formData: FormData,
): Promise<ActionState> {
  return runManagerAction(async ({ tenant }) => {
    const id = uuidSchema.safeParse(formString(formData, 'id'));
    if (!id.success) return fail('Unknown card.');
    try {
      await deletePaymentMethod(tenant.id, id.data);
      revalidatePath('/dashboard/settings');
      return succeed('Card removed.');
    } catch (error) {
      return fromService(error);
    }
  });
}

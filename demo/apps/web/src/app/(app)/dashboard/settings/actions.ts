'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { eq, getDatabase, tenants } from '@pbx/db';
import { type ActionState, invalid, succeed } from '@/lib/action-state';
import { runManagerAction } from '@/lib/actions';
import { businessNameSchema, formString, timezoneSchema } from '@/lib/validation';

const schema = z.object({ name: businessNameSchema, timezone: timezoneSchema });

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

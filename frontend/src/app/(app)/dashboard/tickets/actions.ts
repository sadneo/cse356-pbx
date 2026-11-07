'use server';

import { revalidatePath } from 'next/cache';
import { type ActionState, fail, invalid, succeed } from '@/lib/action-state';
import { runSignedInAction } from '@/lib/actions';
import { formString, uuidSchema } from '@/lib/validation';
import { ServiceError } from '@/lib/v1/errors';
import { closeTicket, createTicket, createTicketSchema } from '@/lib/v1/services/tickets';

function fromService(error: unknown): ActionState {
  if (error instanceof ServiceError) return fail(error.message, error.fields);
  throw error;
}

export async function createTicketAction(
  _previous: ActionState,
  formData: FormData,
): Promise<ActionState> {
  return runSignedInAction(async ({ tenant, user }) => {
    const parsed = createTicketSchema.safeParse({
      subject: formString(formData, 'subject'),
      description: formString(formData, 'description'),
    });
    if (!parsed.success) return invalid(parsed.error);
    try {
      await createTicket(tenant.id, user.id, parsed.data);
      revalidatePath('/dashboard/tickets');
      revalidatePath('/dashboard/support');
      return succeed('Ticket opened.');
    } catch (error) {
      return fromService(error);
    }
  });
}

export async function closeTicketAction(
  _previous: ActionState,
  formData: FormData,
): Promise<ActionState> {
  return runSignedInAction(async ({ tenant }) => {
    const id = uuidSchema.safeParse(formString(formData, 'id'));
    if (!id.success) return fail('Unknown ticket.');
    try {
      await closeTicket(tenant.id, id.data);
      revalidatePath('/dashboard/tickets');
      revalidatePath('/dashboard/support');
      return succeed('Ticket closed.');
    } catch (error) {
      return fromService(error);
    }
  });
}

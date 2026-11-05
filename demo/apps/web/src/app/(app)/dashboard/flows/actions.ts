'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { z } from 'zod';
import {
  and,
  asc,
  eq,
  extensions,
  getDatabase,
  ivrFlowVersions,
  ivrFlows,
  phoneNumbers,
} from '@pbx/db';
import { buildBlankFlow, buildDemoFlow } from '@pbx/ivr';
import { type ActionState, fail, invalid, succeed } from '@/lib/action-state';
import { runManagerAction } from '@/lib/actions';
import { isUniqueViolation } from '@/lib/db-errors';
import { formString, uuidSchema } from '@/lib/validation';

const flowNameSchema = z
  .string()
  .trim()
  .min(1, 'Enter a name')
  .max(60, 'Use at most 60 characters');

const createSchema = z.object({
  name: flowNameSchema,
  template: z.enum(['blank', 'pizza']),
});

export async function createFlowAction(
  _previous: ActionState,
  formData: FormData,
): Promise<ActionState> {
  return runManagerAction(async ({ tenant, user }) => {
    const parsed = createSchema.safeParse({
      name: formString(formData, 'name'),
      template: formString(formData, 'template') || 'blank',
    });
    if (!parsed.success) return invalid(parsed.error);

    const db = getDatabase();
    let definition = buildBlankFlow();
    if (parsed.data.template === 'pizza') {
      const staff = await db
        .select({ number: extensions.number })
        .from(extensions)
        .where(and(eq(extensions.tenantId, tenant.id), eq(extensions.enabled, true)))
        .orderBy(asc(extensions.number))
        .limit(2);
      const [first, second] = staff;
      if (!first)
        return fail('Create at least one extension first; the starter menu rings your staff.');
      definition = buildDemoFlow({
        kitchenExtension: first.number,
        counterExtension: (second ?? first).number,
        timezone: tenant.timezone,
      });
    }

    let flowId: string;
    try {
      flowId = await db.transaction(async (tx) => {
        const [flow] = await tx
          .insert(ivrFlows)
          .values({ tenantId: tenant.id, name: parsed.data.name })
          .returning({ id: ivrFlows.id });
        if (!flow) throw new Error('Flow insert returned no row');
        await tx
          .insert(ivrFlowVersions)
          .values({ flowId: flow.id, version: 1, definition, createdBy: user.id });
        return flow.id;
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        return fail('A flow with this name already exists.', { name: 'Already in use' });
      }
      throw error;
    }
    revalidatePath('/dashboard/flows');
    // Opens the version page of the new flow (throws a redirect, so nothing after it runs).
    redirect(`/dashboard/flows/${flowId}`);
  });
}

const renameSchema = z.object({
  flowId: uuidSchema,
  name: flowNameSchema,
  description: z.string().trim().max(200, 'Use at most 200 characters'),
});

export async function renameFlowAction(
  _previous: ActionState,
  formData: FormData,
): Promise<ActionState> {
  return runManagerAction(async ({ tenant }) => {
    const parsed = renameSchema.safeParse({
      flowId: formString(formData, 'flowId'),
      name: formString(formData, 'name'),
      description: formString(formData, 'description'),
    });
    if (!parsed.success) return invalid(parsed.error);

    try {
      await getDatabase()
        .update(ivrFlows)
        .set({
          name: parsed.data.name,
          description: parsed.data.description || null,
          updatedAt: new Date(),
        })
        .where(and(eq(ivrFlows.id, parsed.data.flowId), eq(ivrFlows.tenantId, tenant.id)));
    } catch (error) {
      if (isUniqueViolation(error)) return fail('A flow with this name already exists.');
      throw error;
    }
    revalidatePath('/dashboard/flows');
    revalidatePath(`/dashboard/flows/${parsed.data.flowId}`);
    return succeed('Saved.');
  });
}

export async function deleteFlowAction(
  _previous: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const result = await runManagerAction(async ({ tenant }) => {
    const id = uuidSchema.safeParse(formString(formData, 'flowId'));
    if (!id.success) return fail('Unknown flow.');

    const db = getDatabase();
    const assigned = await db
      .select({ e164: phoneNumbers.e164 })
      .from(phoneNumbers)
      .where(and(eq(phoneNumbers.ivrFlowId, id.data), eq(phoneNumbers.tenantId, tenant.id)));
    if (assigned.length > 0) {
      return fail(
        `Used by ${assigned.map((entry) => entry.e164).join(', ')}. Point those numbers at another flow first.`,
      );
    }
    await db
      .delete(ivrFlows)
      .where(and(eq(ivrFlows.id, id.data), eq(ivrFlows.tenantId, tenant.id)));
    return succeed('Flow deleted.');
  });

  revalidatePath('/dashboard/flows');
  return result;
}

const publishSchema = z.object({
  flowId: uuidSchema,
  /** "none" takes the flow offline (it becomes a draft). */
  version: z.union([z.literal('none'), z.coerce.number().int().min(1)]),
});

export async function publishVersionAction(
  _previous: ActionState,
  formData: FormData,
): Promise<ActionState> {
  return runManagerAction(async ({ tenant }) => {
    const parsed = publishSchema.safeParse({
      flowId: formString(formData, 'flowId'),
      version: formString(formData, 'version'),
    });
    if (!parsed.success) return invalid(parsed.error);

    const db = getDatabase();
    const [flow] = await db
      .select({ id: ivrFlows.id })
      .from(ivrFlows)
      .where(and(eq(ivrFlows.id, parsed.data.flowId), eq(ivrFlows.tenantId, tenant.id)))
      .limit(1);
    if (!flow) return fail('Unknown flow.');

    if (parsed.data.version === 'none') {
      await db
        .update(ivrFlows)
        .set({ publishedVersion: null, updatedAt: new Date() })
        .where(eq(ivrFlows.id, flow.id));
    } else {
      const [version] = await db
        .select({ version: ivrFlowVersions.version })
        .from(ivrFlowVersions)
        .where(
          and(
            eq(ivrFlowVersions.flowId, flow.id),
            eq(ivrFlowVersions.version, parsed.data.version),
          ),
        )
        .limit(1);
      if (!version) return fail('Unknown version.');
      await db
        .update(ivrFlows)
        .set({ publishedVersion: version.version, updatedAt: new Date() })
        .where(eq(ivrFlows.id, flow.id));
    }
    revalidatePath(`/dashboard/flows/${flow.id}`);
    revalidatePath('/dashboard/flows');
    return succeed(
      parsed.data.version === 'none'
        ? 'Flow taken offline.'
        : `Version ${parsed.data.version} is live.`,
    );
  });
}

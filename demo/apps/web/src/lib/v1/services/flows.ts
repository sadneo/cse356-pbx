import {
  and,
  asc,
  audioAssets,
  count,
  desc,
  eq,
  getDatabase,
  inArray,
  ivrFlowVersions,
  ivrFlows,
  phoneNumbers,
} from '@pbx/db';
import { pageOffset, toPaged, type ListPage, type Paged } from '@/lib/pagination';
import {
  type FlowDefinitionInput,
  buildBlankFlow,
  canonicalJson,
  collectAssetIds,
  parseFlow,
} from '@pbx/ivr';
import { isUniqueViolation } from '@/lib/db-errors';
import { z } from 'zod';
import { badRequest, conflict, notFound } from '../errors';
import { iso } from '../serialize';

export const createFlowSchema = z.object({
  name: z.string().trim().min(1).max(60),
  description: z.string().trim().max(200).optional(),
});

export const saveFlowSchema = z.object({
  name: z.string().trim().min(1).max(60).optional(),
  description: z.string().trim().max(200).nullable().optional(),
  definition: z.unknown().optional(),
  publish: z.boolean().optional(),
});

export function presentFlow(
  flow: typeof ivrFlows.$inferSelect,
  extras: {
    definition?: FlowDefinitionInput | null;
    version?: number | null;
    includeDefinition?: boolean;
  } = {},
) {
  const presented = {
    id: flow.id,
    name: flow.name,
    description: flow.description,
    publishedVersion: flow.publishedVersion,
    latestVersion: extras.version ?? null,
    createdAt: iso(flow.createdAt),
    updatedAt: iso(flow.updatedAt),
  };
  if (extras.includeDefinition === false) return presented;
  return { ...presented, definition: extras.definition ?? null };
}

export async function listFlows(tenantId: string): Promise<ReturnType<typeof presentFlow>[]>;
export async function listFlows(
  tenantId: string,
  page: ListPage,
): Promise<Paged<ReturnType<typeof presentFlow>>>;
export async function listFlows(tenantId: string, page?: ListPage) {
  const db = getDatabase();
  const where = eq(ivrFlows.tenantId, tenantId);
  if (!page) {
    const rows = await db.select().from(ivrFlows).where(where);
    return rows.map((row) => presentFlow(row, { includeDefinition: false }));
  }
  const [[total], rows] = await Promise.all([
    db.select({ total: count() }).from(ivrFlows).where(where),
    db
      .select()
      .from(ivrFlows)
      .where(where)
      .orderBy(asc(ivrFlows.name))
      .limit(page.pageSize)
      .offset(pageOffset(page.page, page.pageSize)),
  ]);
  return toPaged(
    page,
    total?.total ?? 0,
    rows.map((row) => presentFlow(row, { includeDefinition: false })),
  );
}

async function ownedFlow(tenantId: string, id: string) {
  const [flow] = await getDatabase()
    .select()
    .from(ivrFlows)
    .where(and(eq(ivrFlows.id, id), eq(ivrFlows.tenantId, tenantId)))
    .limit(1);
  if (!flow) throw notFound('Unknown flow');
  return flow;
}

export async function getFlow(tenantId: string, id: string) {
  const flow = await ownedFlow(tenantId, id);
  const [latest] = await getDatabase()
    .select()
    .from(ivrFlowVersions)
    .where(eq(ivrFlowVersions.flowId, flow.id))
    .orderBy(desc(ivrFlowVersions.version))
    .limit(1);
  return presentFlow(flow, {
    definition: latest?.definition ?? null,
    version: latest?.version ?? null,
  });
}

export async function createFlow(
  tenantId: string,
  userId: string | null,
  input: z.infer<typeof createFlowSchema>,
) {
  try {
    const created = await getDatabase().transaction(async (tx) => {
      const [flow] = await tx
        .insert(ivrFlows)
        .values({
          tenantId,
          name: input.name,
          description: input.description ?? null,
        })
        .returning();
      if (!flow) throw new Error('Flow insert returned no row');
      await tx.insert(ivrFlowVersions).values({
        flowId: flow.id,
        version: 1,
        definition: buildBlankFlow(),
        createdBy: userId,
      });
      return flow;
    });
    return getFlow(tenantId, created.id);
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw conflict('A flow with this name already exists.', { name: 'Already in use' });
    }
    throw error;
  }
}

export async function saveFlow(
  tenantId: string,
  userId: string | null,
  id: string,
  input: z.infer<typeof saveFlowSchema>,
) {
  const flow = await ownedFlow(tenantId, id);
  const db = getDatabase();

  if (input.name !== undefined || input.description !== undefined) {
    try {
      await db
        .update(ivrFlows)
        .set({
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.description !== undefined ? { description: input.description } : {}),
          updatedAt: new Date(),
        })
        .where(eq(ivrFlows.id, flow.id));
    } catch (error) {
      if (isUniqueViolation(error)) throw conflict('A flow with this name already exists.');
      throw error;
    }
  }

  if (input.definition !== undefined) {
    const parsed = parseFlow(input.definition);
    if (!parsed.ok) {
      throw badRequest(
        `The flow has problems: ${parsed.errors
          .slice(0, 3)
          .map((issue) => issue.message)
          .join('; ')}`,
      );
    }
    const assetIds = collectAssetIds(parsed.flow);
    if (assetIds.length > 0) {
      const found = await db
        .select({ id: audioAssets.id })
        .from(audioAssets)
        .where(and(eq(audioAssets.tenantId, tenantId), inArray(audioAssets.id, assetIds)));
      if (found.length !== assetIds.length) {
        throw badRequest('The flow uses an audio file that does not exist anymore.');
      }
    }
    await db.transaction(async (tx) => {
      const [latest] = await tx
        .select()
        .from(ivrFlowVersions)
        .where(eq(ivrFlowVersions.flowId, flow.id))
        .orderBy(desc(ivrFlowVersions.version))
        .limit(1);
      const unchanged = latest && canonicalJson(latest.definition) === canonicalJson(parsed.flow);
      let version = latest?.version ?? 0;
      if (!unchanged) {
        version += 1;
        await tx.insert(ivrFlowVersions).values({
          flowId: flow.id,
          version,
          definition: parsed.flow,
          createdBy: userId,
        });
      }
      await tx
        .update(ivrFlows)
        .set({
          updatedAt: new Date(),
          ...(input.publish ? { publishedVersion: version } : {}),
        })
        .where(eq(ivrFlows.id, flow.id));
    });
  } else if (input.publish === true) {
    const [latest] = await db
      .select({ version: ivrFlowVersions.version })
      .from(ivrFlowVersions)
      .where(eq(ivrFlowVersions.flowId, flow.id))
      .orderBy(desc(ivrFlowVersions.version))
      .limit(1);
    if (!latest) throw badRequest('Save a definition before publishing.');
    await db
      .update(ivrFlows)
      .set({ publishedVersion: latest.version, updatedAt: new Date() })
      .where(eq(ivrFlows.id, flow.id));
  } else if (input.publish === false) {
    // Draft: inbound callers stop using this flow until a version is published again.
    await db
      .update(ivrFlows)
      .set({ publishedVersion: null, updatedAt: new Date() })
      .where(eq(ivrFlows.id, flow.id));
  }

  return getFlow(tenantId, id);
}

export async function deleteFlow(tenantId: string, id: string): Promise<void> {
  const flow = await ownedFlow(tenantId, id);
  const assigned = await getDatabase()
    .select({ e164: phoneNumbers.e164 })
    .from(phoneNumbers)
    .where(and(eq(phoneNumbers.ivrFlowId, flow.id), eq(phoneNumbers.tenantId, tenantId)));
  if (assigned.length > 0) {
    throw badRequest(
      `Used by ${assigned.map((entry) => entry.e164).join(', ')}. Point those numbers at another flow first.`,
    );
  }
  await getDatabase().delete(ivrFlows).where(eq(ivrFlows.id, flow.id));
}

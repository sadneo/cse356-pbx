import { type Database, and, eq, inArray, ivrFlowVersions, ivrFlows, max, or } from "@pbx/db";
import type { FlowDefinitionInput } from "@pbx/ivr";

/** One flow definition that is, or may soon be, used by callers. */
export interface ActiveFlowDefinition {
  flowId: string;
  flowName: string;
  version: number;
  /** True when callers currently get this version. */
  published: boolean;
  definition: FlowDefinitionInput;
}

/**
 * Loads the published and the newest version of every flow of a tenant. Those are the versions
 * that matter when deciding whether an audio file or an extension may be deleted: older
 * versions are history only.
 */
export async function loadActiveDefinitions(
  db: Database,
  tenantId: string,
): Promise<ActiveFlowDefinition[]> {
  const flows = await db.select().from(ivrFlows).where(eq(ivrFlows.tenantId, tenantId));
  if (flows.length === 0) return [];

  const latest = await db
    .select({ flowId: ivrFlowVersions.flowId, version: max(ivrFlowVersions.version) })
    .from(ivrFlowVersions)
    .where(
      inArray(
        ivrFlowVersions.flowId,
        flows.map((flow) => flow.id),
      ),
    )
    .groupBy(ivrFlowVersions.flowId);
  const latestByFlow = new Map(latest.map((row) => [row.flowId, row.version]));

  const wanted = flows.flatMap((flow) => {
    const versions = new Set<number>();
    if (flow.publishedVersion !== null) versions.add(flow.publishedVersion);
    const newest = latestByFlow.get(flow.id);
    if (newest !== undefined && newest !== null) versions.add(newest);
    return [...versions].map((version) => ({ flow, version }));
  });
  if (wanted.length === 0) return [];

  const rows = await db
    .select()
    .from(ivrFlowVersions)
    .where(
      or(
        ...wanted.map(({ flow, version }) =>
          and(eq(ivrFlowVersions.flowId, flow.id), eq(ivrFlowVersions.version, version)),
        ),
      ),
    );

  return rows.flatMap((row) => {
    const flow = flows.find((candidate) => candidate.id === row.flowId);
    if (!flow) return [];
    return [
      {
        flowId: flow.id,
        flowName: flow.name,
        version: row.version,
        published: flow.publishedVersion === row.version,
        definition: row.definition,
      },
    ];
  });
}

/** Names of the flows (without duplicates) whose active definitions satisfy `uses`. */
export function flowNamesUsing(
  definitions: ActiveFlowDefinition[],
  uses: (definition: FlowDefinitionInput) => boolean,
): string[] {
  return [
    ...new Set(
      definitions.filter((entry) => uses(entry.definition)).map((entry) => entry.flowName),
    ),
  ];
}

import {
  type Database,
  and,
  asc,
  eq,
  extensions,
  gt,
  isNull,
  ivrFlowVersions,
  ivrFlows,
  or,
  phoneNumbers,
  tenants,
} from '@pbx/db';
import type { DialplanRepository, FlowSnapshot, TenantRef } from './dialplan';

const tenantColumns = {
  id: tenants.id,
  sipDomain: tenants.sipDomain,
  timezone: tenants.timezone,
  internationalEnabled: tenants.internationalEnabled,
};

/** Postgres implementation of the dialplan data access. */
export function createDialplanRepository(db: Database): DialplanRepository {
  return {
    async findDid(e164) {
      const [row] = await db
        .select({
          tenant: tenantColumns,
          flowId: ivrFlows.id,
          publishedVersion: ivrFlows.publishedVersion,
          releasedAt: phoneNumbers.releasedAt,
          paidThrough: phoneNumbers.paidThrough,
        })
        .from(phoneNumbers)
        .innerJoin(tenants, eq(tenants.id, phoneNumbers.tenantId))
        .leftJoin(ivrFlows, eq(ivrFlows.id, phoneNumbers.ivrFlowId))
        .where(eq(phoneNumbers.e164, e164))
        .limit(1);
      if (!row) return null;
      // Released numbers keep ringing until the prepaid period ends, then they stop.
      if (row.releasedAt && (!row.paidThrough || row.paidThrough.getTime() <= Date.now())) {
        return null;
      }
      if (!row.flowId || row.publishedVersion === null) return { tenant: row.tenant, flow: null };

      const [version] = await db
        .select({ id: ivrFlowVersions.id, definition: ivrFlowVersions.definition })
        .from(ivrFlowVersions)
        .where(
          and(
            eq(ivrFlowVersions.flowId, row.flowId),
            eq(ivrFlowVersions.version, row.publishedVersion),
          ),
        )
        .limit(1);
      if (!version) return { tenant: row.tenant, flow: null };

      const flow: FlowSnapshot = {
        tenant: row.tenant,
        flowId: row.flowId,
        flowVersionId: version.id,
        definition: version.definition,
      };
      return { tenant: row.tenant, flow };
    },

    async findTenantByDomain(domain): Promise<TenantRef | null> {
      const [tenant] = await db
        .select(tenantColumns)
        .from(tenants)
        .where(eq(tenants.sipDomain, domain))
        .limit(1);
      return tenant ?? null;
    },

    async extensionExists(tenantId, number) {
      const [row] = await db
        .select({ id: extensions.id })
        .from(extensions)
        .where(
          and(
            eq(extensions.tenantId, tenantId),
            eq(extensions.number, number),
            eq(extensions.enabled, true),
          ),
        )
        .limit(1);
      return Boolean(row);
    },

    async outboundCallerId(tenantId) {
      const [row] = await db
        .select({ e164: phoneNumbers.e164 })
        .from(phoneNumbers)
        .where(
          and(
            eq(phoneNumbers.tenantId, tenantId),
            or(isNull(phoneNumbers.releasedAt), gt(phoneNumbers.paidThrough, new Date())),
          ),
        )
        .orderBy(asc(phoneNumbers.kind), asc(phoneNumbers.e164))
        .limit(1);
      return row?.e164 ?? null;
    },

    async loadFlowVersion(flowVersionId) {
      const [row] = await db
        .select({
          tenant: tenantColumns,
          flowId: ivrFlowVersions.flowId,
          flowVersionId: ivrFlowVersions.id,
          definition: ivrFlowVersions.definition,
        })
        .from(ivrFlowVersions)
        .innerJoin(ivrFlows, eq(ivrFlows.id, ivrFlowVersions.flowId))
        .innerJoin(tenants, eq(tenants.id, ivrFlows.tenantId))
        .where(eq(ivrFlowVersions.id, flowVersionId))
        .limit(1);
      return row ?? null;
    },
  };
}

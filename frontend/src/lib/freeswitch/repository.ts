import {
  type Database,
  and,
  asc,
  callerBlocklist,
  count,
  eq,
  extensionRingNumbers,
  extensions,
  gt,
  inArray,
  isNull,
  ivrFlowVersions,
  ivrFlows,
  or,
  phoneNumbers,
  tenants,
  voicemails,
} from "@pbx/db";
import { deleteObject } from "@/lib/storage";
import type { DialplanRepository, ExtensionRingMap, FlowSnapshot, TenantRef } from "./dialplan";
import type { ExtensionFeature } from "./features";

const tenantColumns = {
  id: tenants.id,
  sipDomain: tenants.sipDomain,
  timezone: tenants.timezone,
  status: tenants.status,
  internationalEnabled: tenants.internationalEnabled,
  recordingEnabled: tenants.recordingEnabled,
};

async function toFeature(
  db: Database,
  row: typeof extensions.$inferSelect,
): Promise<ExtensionFeature> {
  const rings = await db
    .select({ e164: extensionRingNumbers.e164 })
    .from(extensionRingNumbers)
    .where(eq(extensionRingNumbers.extensionId, row.id));
  let forwardSipUser: string | null = null;
  if (row.forwardTargetKind === "extension" && row.forwardTarget) {
    const [target] = await db
      .select({ sipUsername: extensions.sipUsername })
      .from(extensions)
      .where(and(eq(extensions.tenantId, row.tenantId), eq(extensions.number, row.forwardTarget)))
      .limit(1);
    forwardSipUser = target?.sipUsername ?? null;
  }
  return {
    id: row.id,
    number: row.number,
    sipUsername: row.sipUsername,
    voicemailEnabled: row.voicemailEnabled,
    enabled: row.enabled,
    forwardMode: row.forwardMode,
    forwardTargetKind: row.forwardTargetKind,
    forwardTarget: row.forwardTarget,
    forwardSipUser,
    ringNumbers: rings.map((ring) => ring.e164),
  };
}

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

    async findTenantById(id): Promise<TenantRef | null> {
      const [tenant] = await db
        .select(tenantColumns)
        .from(tenants)
        .where(eq(tenants.id, id))
        .limit(1);
      return tenant ?? null;
    },

    async getExtension(tenantId, number) {
      const [row] = await db
        .select()
        .from(extensions)
        .where(and(eq(extensions.tenantId, tenantId), eq(extensions.number, number)))
        .limit(1);
      return row ? toFeature(db, row) : null;
    },

    async findExtensionByCaller(tenantId, fromUser) {
      const trimmed = fromUser.trim();
      if (!trimmed) return null;
      const [byNumber] = await db
        .select()
        .from(extensions)
        .where(and(eq(extensions.tenantId, tenantId), eq(extensions.number, trimmed)))
        .limit(1);
      if (byNumber) return toFeature(db, byNumber);
      const [byUser] = await db
        .select()
        .from(extensions)
        .where(and(eq(extensions.tenantId, tenantId), eq(extensions.sipUsername, trimmed)))
        .limit(1);
      return byUser ? toFeature(db, byUser) : null;
    },

    async extensionRingMap(tenantId): Promise<ExtensionRingMap> {
      const rows = await db
        .select({
          id: extensions.id,
          number: extensions.number,
          sipUsername: extensions.sipUsername,
        })
        .from(extensions)
        .where(eq(extensions.tenantId, tenantId));
      const sipUsernames: Record<string, string> = {};
      const ids: string[] = [];
      for (const row of rows) {
        sipUsernames[row.number] = row.sipUsername;
        ids.push(row.id);
      }
      const simRingNumbers: Record<string, string[]> = {};
      if (ids.length === 0) return { sipUsernames, simRingNumbers };
      const rings = await db
        .select({
          extensionId: extensionRingNumbers.extensionId,
          e164: extensionRingNumbers.e164,
        })
        .from(extensionRingNumbers)
        .where(inArray(extensionRingNumbers.extensionId, ids));
      const numberById = new Map(rows.map((row) => [row.id, row.number]));
      for (const ring of rings) {
        const number = numberById.get(ring.extensionId);
        if (!number) continue;
        simRingNumbers[number] ??= [];
        simRingNumbers[number].push(ring.e164);
      }
      return { sipUsernames, simRingNumbers };
    },

    async isBlocked(tenantId, callerE164) {
      const [row] = await db
        .select({ id: callerBlocklist.id })
        .from(callerBlocklist)
        .where(
          and(eq(callerBlocklist.tenantId, tenantId), eq(callerBlocklist.callerE164, callerE164)),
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

    async countMailbox(tenantId, mailbox) {
      const [fresh] = await db
        .select({ total: count() })
        .from(voicemails)
        .where(
          and(
            eq(voicemails.tenantId, tenantId),
            eq(voicemails.mailbox, mailbox),
            eq(voicemails.folder, "new"),
          ),
        );
      const [saved] = await db
        .select({ total: count() })
        .from(voicemails)
        .where(
          and(
            eq(voicemails.tenantId, tenantId),
            eq(voicemails.mailbox, mailbox),
            eq(voicemails.folder, "saved"),
          ),
        );
      return { newCount: fresh?.total ?? 0, savedCount: saved?.total ?? 0 };
    },

    async listMailbox(tenantId, mailbox, folder) {
      return db
        .select({ id: voicemails.id, folder: voicemails.folder })
        .from(voicemails)
        .where(
          and(
            eq(voicemails.tenantId, tenantId),
            eq(voicemails.mailbox, mailbox),
            eq(voicemails.folder, folder),
          ),
        )
        .orderBy(asc(voicemails.createdAt));
    },

    async getVoicemail(tenantId, id) {
      const [row] = await db
        .select({ id: voicemails.id, folder: voicemails.folder })
        .from(voicemails)
        .where(and(eq(voicemails.id, id), eq(voicemails.tenantId, tenantId)))
        .limit(1);
      return row ?? null;
    },

    async setVoicemailFolder(id, folder) {
      await db
        .update(voicemails)
        .set({ folder, isRead: folder === "saved" })
        .where(eq(voicemails.id, id));
    },

    async deleteVoicemail(id) {
      const [row] = await db
        .select({ objectKey: voicemails.objectKey })
        .from(voicemails)
        .where(eq(voicemails.id, id))
        .limit(1);
      if (!row) return;
      await db.delete(voicemails).where(eq(voicemails.id, id));
      await deleteObject(row.objectKey);
    },
  };
}

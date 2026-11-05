import {
  and,
  callLogs,
  callRecordings,
  count,
  desc,
  eq,
  getDatabase,
  gte,
  ilike,
  lte,
  or,
  voicemails,
} from '@pbx/db';
import {
  hasCallSearchFilters,
  pageOffset,
  toPaged,
  type ListPage,
  type Paged,
} from '@/lib/pagination';
import { deleteObject, getObject } from '@/lib/storage';
import { notFound } from '../errors';
import { iso } from '../serialize';

export interface CallSearch {
  number?: string;
  from?: Date;
  to?: Date;
  direction?: 'incoming' | 'outgoing' | 'internal';
  extension?: string;
  outcome?: 'answered' | 'busy' | 'no_answer' | 'failed' | 'blocked';
  page: number;
  pageSize: number;
}

export function presentCall(row: typeof callLogs.$inferSelect) {
  return {
    id: row.id,
    direction: row.direction,
    callerNumber: row.callerNumber,
    calleeNumber: row.calleeNumber,
    didNumber: row.didNumber,
    extensionNumber: row.extensionNumber,
    startedAt: iso(row.startedAt),
    answeredAt: iso(row.answeredAt),
    endedAt: iso(row.endedAt),
    durationSec: row.durationSec,
    billableSec: row.billableSec,
    outcome: row.outcome,
    hangupCause: row.hangupCause,
    vendor: row.vendor,
    costCents: row.costCents,
    chargeCents: row.chargeCents,
  };
}

/**
 * Two SQL shapes on purpose:
 * - Browse (no filters): tenant + started_at, which uses call_logs_tenant_started_idx.
 * - Search: ILIKE / equality filters. Partial numbers use the trigram GIN indexes.
 */
export async function searchCalls(tenantId: string, query: CallSearch) {
  const db = getDatabase();
  const filters = [eq(callLogs.tenantId, tenantId)];
  if (hasCallSearchFilters(query)) {
    if (query.number) {
      const pattern = `%${query.number.replace(/[%_]/g, '')}%`;
      filters.push(
        or(ilike(callLogs.callerNumber, pattern), ilike(callLogs.calleeNumber, pattern))!,
      );
    }
    if (query.from) filters.push(gte(callLogs.startedAt, query.from));
    if (query.to) filters.push(lte(callLogs.startedAt, query.to));
    if (query.direction) filters.push(eq(callLogs.direction, query.direction));
    if (query.extension) {
      // CDRs often leave extension_number null and only put the short code in From/To.
      filters.push(
        or(
          eq(callLogs.extensionNumber, query.extension),
          eq(callLogs.callerNumber, query.extension),
          eq(callLogs.calleeNumber, query.extension),
        )!,
      );
    }
    if (query.outcome) filters.push(eq(callLogs.outcome, query.outcome));
  }

  const where = and(...filters);
  const [[total], rows] = await Promise.all([
    db.select({ total: count() }).from(callLogs).where(where),
    db
      .select()
      .from(callLogs)
      .where(where)
      .orderBy(desc(callLogs.startedAt))
      .limit(query.pageSize)
      .offset(pageOffset(query.page, query.pageSize)),
  ]);

  return {
    page: query.page,
    pageSize: query.pageSize,
    total: total?.total ?? 0,
    calls: rows.map(presentCall),
  };
}

export function presentVoicemail(row: typeof voicemails.$inferSelect) {
  return {
    id: row.id,
    mailbox: row.mailbox,
    folder: row.folder,
    callerNumber: row.callerNumber,
    durationSec: row.durationSec,
    isRead: row.isRead,
    createdAt: iso(row.createdAt),
    audioUrl: `/api/v1/voicemail/${row.id}/audio`,
  };
}

export async function listVoicemail(
  tenantId: string,
  page: ListPage,
): Promise<Paged<ReturnType<typeof presentVoicemail>>> {
  const db = getDatabase();
  const where = eq(voicemails.tenantId, tenantId);
  const [[total], rows] = await Promise.all([
    db.select({ total: count() }).from(voicemails).where(where),
    db
      .select()
      .from(voicemails)
      .where(where)
      .orderBy(desc(voicemails.createdAt))
      .limit(page.pageSize)
      .offset(pageOffset(page.page, page.pageSize)),
  ]);
  return toPaged(page, total?.total ?? 0, rows.map(presentVoicemail));
}

export async function deleteVoicemail(tenantId: string, id: string): Promise<void> {
  const db = getDatabase();
  const [message] = await db
    .select()
    .from(voicemails)
    .where(and(eq(voicemails.id, id), eq(voicemails.tenantId, tenantId)))
    .limit(1);
  if (!message) throw notFound('Unknown voicemail');
  await db.delete(voicemails).where(eq(voicemails.id, message.id));
  await deleteObject(message.objectKey);
}

export async function voicemailAudio(tenantId: string, id: string) {
  const [message] = await getDatabase()
    .select({ objectKey: voicemails.objectKey })
    .from(voicemails)
    .where(and(eq(voicemails.id, id), eq(voicemails.tenantId, tenantId)))
    .limit(1);
  if (!message) throw notFound('Unknown voicemail');
  const object = await getObject(message.objectKey);
  if (!object) throw notFound('Unknown voicemail');
  return object;
}

export async function setVoicemailRead(tenantId: string, id: string, isRead: boolean) {
  const [row] = await getDatabase()
    .update(voicemails)
    .set({ isRead })
    .where(and(eq(voicemails.id, id), eq(voicemails.tenantId, tenantId)))
    .returning();
  if (!row) throw notFound('Unknown voicemail');
  return presentVoicemail(row);
}

export function presentRecording(row: {
  id: string;
  callLogId: string | null;
  durationSec: number | null;
  createdAt: Date;
  callerNumber: string | null;
  calleeNumber: string | null;
  direction: (typeof callLogs.$inferSelect)['direction'] | null;
}) {
  return {
    id: row.id,
    callLogId: row.callLogId,
    durationSec: row.durationSec,
    createdAt: iso(row.createdAt),
    callerNumber: row.callerNumber,
    calleeNumber: row.calleeNumber,
    direction: row.direction,
    audioUrl: `/api/v1/recordings/${row.id}/audio`,
  };
}

export async function listRecordings(
  tenantId: string,
  page: ListPage,
): Promise<Paged<ReturnType<typeof presentRecording>>> {
  const db = getDatabase();
  const where = eq(callRecordings.tenantId, tenantId);
  const [[total], rows] = await Promise.all([
    db.select({ total: count() }).from(callRecordings).where(where),
    db
      .select({
        id: callRecordings.id,
        callLogId: callRecordings.callLogId,
        durationSec: callRecordings.durationSec,
        createdAt: callRecordings.createdAt,
        callerNumber: callLogs.callerNumber,
        calleeNumber: callLogs.calleeNumber,
        direction: callLogs.direction,
      })
      .from(callRecordings)
      .leftJoin(callLogs, eq(callLogs.id, callRecordings.callLogId))
      .where(where)
      .orderBy(desc(callRecordings.createdAt))
      .limit(page.pageSize)
      .offset(pageOffset(page.page, page.pageSize)),
  ]);
  return toPaged(page, total?.total ?? 0, rows.map(presentRecording));
}

export async function recordingAudio(tenantId: string, id: string) {
  const [row] = await getDatabase()
    .select({ objectKey: callRecordings.objectKey })
    .from(callRecordings)
    .where(and(eq(callRecordings.id, id), eq(callRecordings.tenantId, tenantId)))
    .limit(1);
  if (!row) throw notFound('Unknown recording');
  const object = await getObject(row.objectKey);
  if (!object) throw notFound('Unknown recording');
  return object;
}

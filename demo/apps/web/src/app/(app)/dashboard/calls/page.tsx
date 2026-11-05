import Link from 'next/link';
import { callLogs, count, desc, eq, getDatabase } from '@pbx/db';
import {
  Badge,
  Card,
  EmptyState,
  PageHeader,
  Table,
  Td,
  Th,
  buttonClass,
  formatDateTime,
  formatDuration,
} from '@/components/ui';
import { requireTenantAuth } from '@/lib/auth/guard';

const PAGE_SIZE = 50;

export default async function CallsPage({
  searchParams,
}: {
  searchParams: Promise<{ page?: string }>;
}) {
  const { tenant } = await requireTenantAuth();
  const { page: pageParam } = await searchParams;
  const page = Math.max(1, Math.floor(Number(pageParam)) || 1);

  const db = getDatabase();
  const [[total], calls] = await Promise.all([
    db.select({ total: count() }).from(callLogs).where(eq(callLogs.tenantId, tenant.id)),
    db
      .select()
      .from(callLogs)
      .where(eq(callLogs.tenantId, tenant.id))
      .orderBy(desc(callLogs.startedAt))
      .limit(PAGE_SIZE)
      .offset((page - 1) * PAGE_SIZE),
  ]);
  const pageCount = Math.max(1, Math.ceil((total?.total ?? 0) / PAGE_SIZE));

  return (
    <>
      <PageHeader
        title="Call log"
        description={`Every call that reached ${tenant.name}. Times are shown in ${tenant.timezone}.`}
      />
      <Card>
        {calls.length === 0 ? (
          <EmptyState>No calls yet.</EmptyState>
        ) : (
          <Table>
            <thead>
              <tr>
                <Th>Started</Th>
                <Th>From</Th>
                <Th>To</Th>
                <Th>Result</Th>
                <Th>Length</Th>
                <Th>Talk time</Th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {calls.map((call) => (
                <tr key={call.id}>
                  <Td className="whitespace-nowrap">
                    {formatDateTime(call.startedAt, tenant.timezone)}
                  </Td>
                  <Td>{call.callerNumber ?? '-'}</Td>
                  <Td className="font-mono text-xs">{call.calleeNumber ?? '-'}</Td>
                  <Td>
                    {call.answeredAt ? (
                      <Badge tone="green">Answered</Badge>
                    ) : (
                      <Badge tone="amber">Not answered</Badge>
                    )}
                    {call.hangupCause && call.hangupCause !== 'NORMAL_CLEARING' ? (
                      <span className="ml-2 text-xs text-slate-500">{call.hangupCause}</span>
                    ) : null}
                  </Td>
                  <Td>{formatDuration(call.durationSec)}</Td>
                  <Td>{formatDuration(call.billSec)}</Td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </Card>

      {pageCount > 1 ? (
        <div className="mt-4 flex items-center justify-between text-sm text-slate-600">
          <span>
            Page {page} of {pageCount}
          </span>
          <div className="flex gap-2">
            {page > 1 ? (
              <Link href={`/dashboard/calls?page=${page - 1}`} className={buttonClass.secondary}>
                Newer
              </Link>
            ) : null}
            {page < pageCount ? (
              <Link href={`/dashboard/calls?page=${page + 1}`} className={buttonClass.secondary}>
                Older
              </Link>
            ) : null}
          </div>
        </div>
      ) : null}
    </>
  );
}

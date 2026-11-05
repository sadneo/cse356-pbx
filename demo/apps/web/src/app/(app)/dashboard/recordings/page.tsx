import Link from 'next/link';
import { PageControls } from '@/components/page-controls';
import { Card, EmptyState, PageHeader, formatDateTime, formatDuration } from '@/components/ui';
import { requireTenantAuth } from '@/lib/auth/guard';
import { parseListPage } from '@/lib/pagination';
import { listRecordings } from '@/lib/v1/services/calls';

export default async function RecordingsPage({
  searchParams,
}: {
  searchParams: Promise<{ page?: string; size?: string }>;
}) {
  const { tenant } = await requireTenantAuth();
  const list = parseListPage(await searchParams);
  const result = await listRecordings(tenant.id, list);
  const recordings = result.rows;

  return (
    <>
      <PageHeader
        title="Recordings"
        description="WAV of answered calls while the call-recording add-on is on. 16-bit PCM mono 8 kHz."
      />
      <Card>
        {recordings.length === 0 ? (
          <EmptyState>
            {tenant.recordingEnabled ? (
              'No recordings yet. Answered calls are stored here.'
            ) : (
              <>
                Turn on call recording under{' '}
                <Link href="/dashboard/settings" className="text-indigo-700 hover:underline">
                  Settings
                </Link>
                . Answered calls are then stored here.
              </>
            )}
          </EmptyState>
        ) : (
          <ul className="divide-y divide-slate-100">
            {recordings.map((row) => (
              <li key={row.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
                <div>
                  <p className="font-medium text-slate-900">
                    {row.callerNumber ?? 'Unknown'}
                    <span className="font-normal text-slate-400"> → </span>
                    {row.calleeNumber ?? 'Unknown'}
                  </p>
                  <p className="text-xs text-slate-500">
                    {row.createdAt ? formatDateTime(new Date(row.createdAt), tenant.timezone) : ''}
                    {row.durationSec != null ? ` · ${formatDuration(row.durationSec)}` : ''}
                    {row.direction ? ` · ${row.direction}` : ''}
                  </p>
                </div>
                <audio
                  controls
                  preload="none"
                  src={`/api/recordings/${row.id}/audio`}
                  className="h-9"
                />
              </li>
            ))}
          </ul>
        )}
      </Card>
      <PageControls
        pathname="/dashboard/recordings"
        query={new URLSearchParams()}
        page={result.page}
        pageSize={result.pageSize}
        total={result.total}
        noun="recordings"
      />
    </>
  );
}

import Link from 'next/link';
import { startOfDayInZone } from '@pbx/billing';
import { PageControls } from '@/components/page-controls';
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
  inputClass,
  selectClass,
} from '@/components/ui';
import { requireTenantAuth } from '@/lib/auth/guard';
import { DEFAULT_PAGE_SIZE, listPageHref, parseListPage } from '@/lib/pagination';
import { searchCalls } from '@/lib/v1/services/calls';

function ymd(value: string | undefined): string | undefined {
  return value && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : undefined;
}

function startOfDay(value: string, timeZone: string): Date {
  return startOfDayInZone(new Date(`${value}T12:00:00.000Z`), timeZone);
}

function nextDayYmd(value: string): string {
  const [year, month, day] = value.split('-').map(Number);
  const utc = new Date(Date.UTC(year ?? 0, (month ?? 1) - 1, (day ?? 1) + 1));
  return utc.toISOString().slice(0, 10);
}

function outcomeTone(outcome: string | null): 'green' | 'amber' | 'red' | 'slate' {
  if (outcome === 'answered') return 'green';
  if (outcome === 'blocked' || outcome === 'failed') return 'red';
  if (outcome === 'busy' || outcome === 'no_answer') return 'amber';
  return 'slate';
}

export default async function CallsPage({
  searchParams,
}: {
  searchParams: Promise<{
    page?: string;
    size?: string;
    number?: string;
    from?: string;
    to?: string;
    direction?: string;
    extension?: string;
    outcome?: string;
  }>;
}) {
  const { tenant } = await requireTenantAuth();
  const params = await searchParams;
  const list = parseListPage(params);
  const number = params.number?.trim() || undefined;
  const fromYmd = ymd(params.from);
  const toYmd = ymd(params.to);
  const direction =
    params.direction === 'incoming' ||
    params.direction === 'outgoing' ||
    params.direction === 'internal'
      ? params.direction
      : undefined;
  const extension = params.extension?.trim() || undefined;
  const outcome =
    params.outcome === 'answered' ||
    params.outcome === 'busy' ||
    params.outcome === 'no_answer' ||
    params.outcome === 'failed' ||
    params.outcome === 'blocked'
      ? params.outcome
      : undefined;

  const from = fromYmd ? startOfDay(fromYmd, tenant.timezone) : undefined;
  const toExclusive = toYmd ? startOfDay(nextDayYmd(toYmd), tenant.timezone) : undefined;
  const to = toExclusive ? new Date(toExclusive.getTime() - 1) : undefined;

  const result = await searchCalls(tenant.id, {
    number,
    from,
    to,
    direction,
    extension,
    outcome,
    page: list.page,
    pageSize: list.pageSize,
  });

  const query = new URLSearchParams();
  if (number) query.set('number', number);
  if (fromYmd) query.set('from', fromYmd);
  if (toYmd) query.set('to', toYmd);
  if (direction) query.set('direction', direction);
  if (extension) query.set('extension', extension);
  if (outcome) query.set('outcome', outcome);

  return (
    <>
      <PageHeader
        title="Call log"
        description={`Newest first. Browse loads a page of this business's calls; Search runs a separate filtered query. Times are shown in ${tenant.timezone}.`}
      />
      <Card className="mb-6">
        <form className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3" method="get">
          <label className="block text-sm">
            <span className="mb-1 block font-medium text-slate-700">Number</span>
            <input
              name="number"
              defaultValue={number ?? ''}
              placeholder="Full or partial"
              className={inputClass}
            />
          </label>
          <label className="block text-sm">
            <span className="mb-1 block font-medium text-slate-700">From</span>
            <input name="from" type="date" defaultValue={fromYmd ?? ''} className={inputClass} />
          </label>
          <label className="block text-sm">
            <span className="mb-1 block font-medium text-slate-700">To</span>
            <input name="to" type="date" defaultValue={toYmd ?? ''} className={inputClass} />
          </label>
          <label className="block text-sm">
            <span className="mb-1 block font-medium text-slate-700">Direction</span>
            <select name="direction" defaultValue={direction ?? ''} className={selectClass}>
              <option value="">Any</option>
              <option value="incoming">Incoming</option>
              <option value="outgoing">Outgoing</option>
              <option value="internal">Internal</option>
            </select>
          </label>
          <label className="block text-sm">
            <span className="mb-1 block font-medium text-slate-700">Extension</span>
            <input
              name="extension"
              defaultValue={extension ?? ''}
              placeholder="101"
              className={inputClass}
            />
          </label>
          <label className="block text-sm">
            <span className="mb-1 block font-medium text-slate-700">Outcome</span>
            <select name="outcome" defaultValue={outcome ?? ''} className={selectClass}>
              <option value="">Any</option>
              <option value="answered">Answered</option>
              <option value="busy">Busy</option>
              <option value="no_answer">No answer</option>
              <option value="failed">Failed</option>
              <option value="blocked">Blocked</option>
            </select>
          </label>
          {list.pageSize !== DEFAULT_PAGE_SIZE ? (
            <input type="hidden" name="size" value={list.pageSize} />
          ) : null}
          <div className="flex items-end gap-2">
            <button type="submit" className={buttonClass.primary}>
              Search
            </button>
            <Link
              href={listPageHref('/dashboard/calls', new URLSearchParams(), {
                page: 1,
                size: list.pageSize,
              })}
              className={buttonClass.secondary}
            >
              Clear
            </Link>
          </div>
        </form>
      </Card>
      <Card>
        {result.calls.length === 0 ? (
          <EmptyState>No calls match those filters.</EmptyState>
        ) : (
          <Table>
            <thead>
              <tr>
                <Th>Started</Th>
                <Th>Direction</Th>
                <Th>From</Th>
                <Th>To</Th>
                <Th>Result</Th>
                <Th>Length</Th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {result.calls.map((call) => (
                <tr key={call.id}>
                  <Td className="whitespace-nowrap">
                    {call.startedAt
                      ? formatDateTime(new Date(call.startedAt), tenant.timezone)
                      : ''}
                  </Td>
                  <Td>{call.direction ?? '-'}</Td>
                  <Td>{call.callerNumber ?? '-'}</Td>
                  <Td className="font-mono text-xs">{call.calleeNumber ?? '-'}</Td>
                  <Td>
                    <Badge tone={outcomeTone(call.outcome)}>{call.outcome ?? 'unknown'}</Badge>
                  </Td>
                  <Td>{formatDuration(call.durationSec)}</Td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </Card>

      <PageControls
        pathname="/dashboard/calls"
        query={query}
        page={result.page}
        pageSize={result.pageSize}
        total={result.total}
        noun="calls"
      />
    </>
  );
}

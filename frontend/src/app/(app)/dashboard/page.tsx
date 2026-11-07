import Link from 'next/link';
import {
  and,
  callLogs,
  count,
  desc,
  eq,
  extensions,
  getDatabase,
  gte,
  ivrFlows,
  phoneNumbers,
  voicemails,
} from '@pbx/db';
import {
  Badge,
  Card,
  EmptyState,
  PageHeader,
  Table,
  Td,
  Th,
  formatDateTime,
  formatDuration,
} from '@/components/ui';
import { requireTenantAuth } from '@/lib/auth/guard';
import { loadSoftphoneDirectory } from '@/lib/softphone';
import { Softphone } from './phone/softphone';

export default async function OverviewPage() {
  const { tenant } = await requireTenantAuth();
  const db = getDatabase();
  const directory = await loadSoftphoneDirectory(tenant.id);
  const startOfToday = new Date();
  startOfToday.setHours(0, 0, 0, 0);

  const [[numbers], [phones], [flows], [today], [unread], recent] = await Promise.all([
    db.select({ total: count() }).from(phoneNumbers).where(eq(phoneNumbers.tenantId, tenant.id)),
    db.select({ total: count() }).from(extensions).where(eq(extensions.tenantId, tenant.id)),
    db.select({ total: count() }).from(ivrFlows).where(eq(ivrFlows.tenantId, tenant.id)),
    db
      .select({ total: count() })
      .from(callLogs)
      .where(and(eq(callLogs.tenantId, tenant.id), gte(callLogs.startedAt, startOfToday))),
    db
      .select({ total: count() })
      .from(voicemails)
      .where(and(eq(voicemails.tenantId, tenant.id), eq(voicemails.isRead, false))),
    db
      .select()
      .from(callLogs)
      .where(eq(callLogs.tenantId, tenant.id))
      .orderBy(desc(callLogs.startedAt))
      .limit(5),
  ]);

  const stats = [
    { label: 'Calls today', value: today?.total ?? 0, href: '/dashboard/calls' },
    { label: 'Unread voicemail', value: unread?.total ?? 0, href: '/dashboard/voicemail' },
    { label: 'Phone numbers', value: numbers?.total ?? 0, href: '/dashboard/numbers' },
    { label: 'Extensions', value: phones?.total ?? 0, href: '/dashboard/extensions' },
  ];

  const steps = [
    {
      done: (phones?.total ?? 0) > 0,
      label: 'Add extensions for your staff phones',
      href: '/dashboard/extensions',
    },
    {
      done: (flows?.total ?? 0) > 0,
      label: 'Build a call flow (menu, hold, voicemail)',
      href: '/dashboard/flows',
    },
    {
      done: (numbers?.total ?? 0) > 0,
      label: 'Attach a business number to the flow',
      href: '/dashboard/numbers',
    },
    {
      done: recent.length > 0,
      label: 'Call your number from the test phone',
      href: '/dashboard/phone',
    },
  ];

  return (
    <>
      <PageHeader
        title={tenant.name}
        description={`SIP domain ${tenant.sipDomain} · time zone ${tenant.timezone}`}
      />

      <div className="mb-8">
        <h2 className="mb-3 text-sm font-semibold text-slate-900">Softphone</h2>
        <Softphone
          wsUrl={directory.wsUrl}
          sipDomain={tenant.sipDomain}
          stunUrl={directory.stunUrl}
          extensions={directory.extensions}
          numbers={directory.numbers}
        />
        {directory.extensions.length === 0 ? (
          <p className="mt-3 text-sm text-slate-600">
            Add an extension to place and answer calls from this page.
          </p>
        ) : null}
      </div>

      <div className="mb-6 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {stats.map((stat) => (
          <Link
            key={stat.label}
            href={stat.href}
            className="rounded-lg border border-slate-200 bg-white p-4 shadow-sm hover:border-indigo-300"
          >
            <p className="text-sm text-slate-500">{stat.label}</p>
            <p className="mt-1 text-3xl font-semibold text-slate-900">{stat.value}</p>
          </Link>
        ))}
      </div>

      <div className="grid gap-6 lg:grid-cols-3">
        <Card title="Recent calls" className="lg:col-span-2">
          {recent.length === 0 ? (
            <EmptyState>No calls yet. Place one from the test phone.</EmptyState>
          ) : (
            <Table>
              <thead>
                <tr>
                  <Th>When</Th>
                  <Th>From</Th>
                  <Th>To</Th>
                  <Th>Length</Th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {recent.map((call) => (
                  <tr key={call.id}>
                    <Td>{formatDateTime(call.startedAt, tenant.timezone)}</Td>
                    <Td>{call.callerNumber ?? '-'}</Td>
                    <Td>{call.calleeNumber ?? '-'}</Td>
                    <Td>{formatDuration(call.durationSec)}</Td>
                  </tr>
                ))}
              </tbody>
            </Table>
          )}
        </Card>

        <Card title="Getting started">
          <ol className="space-y-3 text-sm">
            {steps.map((step) => (
              <li key={step.label} className="flex items-start gap-2">
                <Badge tone={step.done ? 'green' : 'slate'}>{step.done ? 'Done' : 'To do'}</Badge>
                <Link
                  href={step.href}
                  className="text-slate-700 hover:text-indigo-700 hover:underline"
                >
                  {step.label}
                </Link>
              </li>
            ))}
          </ol>
        </Card>
      </div>
    </>
  );
}

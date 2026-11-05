import Link from 'next/link';
import { ActionForm } from '@/components/action-form';
import { PageControls } from '@/components/page-controls';
import {
  Badge,
  Card,
  EmptyState,
  Field,
  PageHeader,
  Table,
  Td,
  Th,
  formatDateTime,
  inputClass,
} from '@/components/ui';
import { requireTenantAuth } from '@/lib/auth/guard';
import { DEFAULT_PAGE_SIZE, listPageHref, parseListPage } from '@/lib/pagination';
import { listTickets } from '@/lib/v1/services/tickets';
import { closeTicketAction, createTicketAction } from './actions';

export default async function TicketsPage({
  searchParams,
}: {
  searchParams: Promise<{ status?: string; page?: string; size?: string }>;
}) {
  const { tenant } = await requireTenantAuth();
  const params = await searchParams;
  const status = params.status === 'open' || params.status === 'closed' ? params.status : undefined;
  const list = parseListPage(params);
  const result = await listTickets(tenant.id, list, status);
  const rows = result.rows;
  const filters = new URLSearchParams();
  if (status) filters.set('status', status);
  const statusHref = (next?: 'open' | 'closed') =>
    listPageHref(
      '/dashboard/tickets',
      next ? new URLSearchParams({ status: next }) : new URLSearchParams(),
      { page: 1, size: list.pageSize === DEFAULT_PAGE_SIZE ? DEFAULT_PAGE_SIZE : list.pageSize },
    );

  return (
    <>
      <PageHeader
        title="Support tickets"
        description="Open a ticket when something fails. Close it when it works again."
      />
      <div className="mb-4 flex gap-3 text-sm">
        <Link
          href={statusHref()}
          className={!status ? 'font-medium text-indigo-700' : 'text-slate-600 hover:underline'}
        >
          All
        </Link>
        <Link
          href={statusHref('open')}
          className={
            status === 'open' ? 'font-medium text-indigo-700' : 'text-slate-600 hover:underline'
          }
        >
          Open
        </Link>
        <Link
          href={statusHref('closed')}
          className={
            status === 'closed' ? 'font-medium text-indigo-700' : 'text-slate-600 hover:underline'
          }
        >
          Closed
        </Link>
      </div>
      <div className="space-y-6">
        <Card>
          {rows.length === 0 ? (
            <EmptyState>No tickets{status ? ` that are ${status}` : ''}.</EmptyState>
          ) : (
            <Table>
              <thead>
                <tr>
                  <Th>Subject</Th>
                  <Th>Status</Th>
                  <Th>Opened</Th>
                  <Th></Th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {rows.map((row) => (
                  <tr key={row.id}>
                    <Td>
                      <p className="font-medium text-slate-900">{row.subject}</p>
                      <p className="mt-1 whitespace-pre-wrap text-xs text-slate-600">
                        {row.description}
                      </p>
                    </Td>
                    <Td>
                      <Badge tone={row.status === 'open' ? 'amber' : 'green'}>{row.status}</Badge>
                    </Td>
                    <Td className="whitespace-nowrap">
                      {row.createdAt
                        ? formatDateTime(new Date(row.createdAt), tenant.timezone)
                        : ''}
                    </Td>
                    <Td>
                      {row.status === 'open' ? (
                        <ActionForm
                          action={closeTicketAction}
                          submitLabel="Close"
                          variant="secondary"
                          inline
                          confirm="Close this ticket?"
                        >
                          <input type="hidden" name="id" value={row.id} />
                        </ActionForm>
                      ) : null}
                    </Td>
                  </tr>
                ))}
              </tbody>
            </Table>
          )}
        </Card>

        <Card title="Open a ticket" description="A short subject and what went wrong.">
          <ActionForm
            action={createTicketAction}
            submitLabel="Open ticket"
            pendingLabel="Sending…"
            resetOnSuccess
            className="max-w-lg"
          >
            <Field label="Subject">
              <input name="subject" required maxLength={120} className={inputClass} />
            </Field>
            <Field label="Description">
              <textarea
                name="description"
                required
                maxLength={4000}
                rows={5}
                className={inputClass}
              />
            </Field>
          </ActionForm>
        </Card>
      </div>
      <PageControls
        pathname="/dashboard/tickets"
        query={filters}
        page={result.page}
        pageSize={result.pageSize}
        total={result.total}
        noun="tickets"
      />
    </>
  );
}

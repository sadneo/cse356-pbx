import Link from 'next/link';
import { eq, getDatabase, phoneNumbers } from '@pbx/db';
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
  buttonClass,
  formatDateTime,
  inputClass,
  selectClass,
} from '@/components/ui';
import { canManage, requireTenantAuth } from '@/lib/auth/guard';
import { parseListPage } from '@/lib/pagination';
import { listFlows } from '@/lib/v1/services/flows';
import { createFlowAction, deleteFlowAction } from './actions';

export default async function FlowsPage({
  searchParams,
}: {
  searchParams: Promise<{ page?: string; size?: string }>;
}) {
  const { tenant, role } = await requireTenantAuth();
  const manage = canManage(role);
  const db = getDatabase();
  const list = parseListPage(await searchParams);

  const [flowsPage, numbers] = await Promise.all([
    listFlows(tenant.id, list),
    db.select().from(phoneNumbers).where(eq(phoneNumbers.tenantId, tenant.id)),
  ]);
  const flows = flowsPage.rows;

  return (
    <>
      <PageHeader
        title="Call flows"
        description="What happens when someone calls: greetings, menus, hold music, transfers and voicemail. Every save creates a new version; calls in progress are never interrupted."
      />

      <div className="space-y-6">
        <Card>
          {flows.length === 0 ? (
            <EmptyState>No call flows yet. Create one below.</EmptyState>
          ) : (
            <Table>
              <thead>
                <tr>
                  <Th>Name</Th>
                  <Th>Status</Th>
                  <Th>Numbers</Th>
                  <Th>Updated</Th>
                  <Th />
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {flows.map((flow) => {
                  const assigned = numbers.filter((number) => number.ivrFlowId === flow.id);
                  return (
                    <tr key={flow.id}>
                      <Td>
                        <Link
                          href={`/dashboard/flows/${flow.id}`}
                          className="font-medium text-indigo-700 hover:underline"
                        >
                          {flow.name}
                        </Link>
                        {flow.description ? (
                          <p className="text-xs text-slate-500">{flow.description}</p>
                        ) : null}
                      </Td>
                      <Td>
                        {flow.publishedVersion === null ? (
                          <Badge tone="amber">Draft</Badge>
                        ) : (
                          <Badge tone="green">Live: version {flow.publishedVersion}</Badge>
                        )}
                      </Td>
                      <Td className="font-mono text-xs">
                        {assigned.length === 0
                          ? '-'
                          : assigned.map((number) => number.e164).join(', ')}
                      </Td>
                      <Td>
                        {flow.updatedAt
                          ? formatDateTime(new Date(flow.updatedAt), tenant.timezone)
                          : ''}
                      </Td>
                      <Td>
                        <div className="flex items-start gap-2">
                          <Link
                            href={`/dashboard/flows/${flow.id}`}
                            className={buttonClass.secondary}
                          >
                            {manage ? 'Edit' : 'View'}
                          </Link>
                          {manage ? (
                            <ActionForm
                              action={deleteFlowAction}
                              submitLabel="Delete"
                              variant="danger"
                              confirm={`Delete the flow "${flow.name}" and all of its versions?`}
                              inline
                            >
                              <input type="hidden" name="flowId" value={flow.id} />
                            </ActionForm>
                          ) : null}
                        </div>
                      </Td>
                    </tr>
                  );
                })}
              </tbody>
            </Table>
          )}
        </Card>

        {manage ? (
          <Card title="Create a call flow">
            <ActionForm
              action={createFlowAction}
              submitLabel="Create and open editor"
              pendingLabel="Creating…"
              className="max-w-md"
            >
              <Field label="Name">
                <input
                  name="name"
                  required
                  maxLength={60}
                  placeholder="Main number"
                  className={inputClass}
                />
              </Field>
              <Field
                label="Start from"
                hint="A chime, then voicemail is empty except those two nodes. The restaurant template follows opening hours and rings the first two extensions."
              >
                <select name="template" defaultValue="blank" className={selectClass}>
                  <option value="blank">A chime, then voicemail</option>
                  <option value="pizza">Restaurant starter menu</option>
                </select>
              </Field>
            </ActionForm>
          </Card>
        ) : null}
      </div>
      <PageControls
        pathname="/dashboard/flows"
        query={new URLSearchParams()}
        page={flowsPage.page}
        pageSize={flowsPage.pageSize}
        total={flowsPage.total}
        noun="flows"
        labels="pages"
      />
    </>
  );
}

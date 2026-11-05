import Link from 'next/link';
import { asc, eq, getDatabase, ivrFlows, phoneNumbers } from '@pbx/db';
import { ActionForm } from '@/components/action-form';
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
} from '@/components/ui';
import { canManage, requireTenantAuth } from '@/lib/auth/guard';
import { createFlowAction, deleteFlowAction } from './actions';

export default async function FlowsPage() {
  const { tenant, role } = await requireTenantAuth();
  const manage = canManage(role);
  const db = getDatabase();

  const [flows, numbers] = await Promise.all([
    db.select().from(ivrFlows).where(eq(ivrFlows.tenantId, tenant.id)).orderBy(asc(ivrFlows.name)),
    db.select().from(phoneNumbers).where(eq(phoneNumbers.tenantId, tenant.id)),
  ]);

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
                      <Td>{formatDateTime(flow.updatedAt, tenant.timezone)}</Td>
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
                <select
                  name="template"
                  defaultValue="blank"
                  className={`${inputClass} cursor-pointer`}
                >
                  <option value="blank">A chime, then voicemail</option>
                  <option value="pizza">Restaurant starter menu</option>
                </select>
              </Field>
            </ActionForm>
          </Card>
        ) : null}
      </div>
    </>
  );
}

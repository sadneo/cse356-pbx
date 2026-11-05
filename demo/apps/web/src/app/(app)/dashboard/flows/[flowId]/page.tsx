import Link from 'next/link';
import { notFound } from 'next/navigation';
import {
  and,
  desc,
  eq,
  getDatabase,
  ivrFlowVersions,
  ivrFlows,
  phoneNumbers,
  users,
} from '@pbx/db';
import { ActionForm } from '@/components/action-form';
import {
  Badge,
  Card,
  Field,
  PageHeader,
  Table,
  Td,
  Th,
  formatDateTime,
  inputClass,
} from '@/components/ui';
import { canManage, requireTenantAuth } from '@/lib/auth/guard';
import { uuidSchema } from '@/lib/validation';
import { publishVersionAction, renameFlowAction } from '../actions';

export default async function FlowVersionsPage({
  params,
}: {
  params: Promise<{ flowId: string }>;
}) {
  const { tenant, role } = await requireTenantAuth();
  const manage = canManage(role);
  const { flowId } = await params;
  if (!uuidSchema.safeParse(flowId).success) notFound();

  const db = getDatabase();
  const [flow] = await db
    .select()
    .from(ivrFlows)
    .where(and(eq(ivrFlows.id, flowId), eq(ivrFlows.tenantId, tenant.id)))
    .limit(1);
  if (!flow) notFound();

  const [versions, assigned] = await Promise.all([
    db
      .select({
        version: ivrFlowVersions.version,
        createdAt: ivrFlowVersions.createdAt,
        author: users.name,
      })
      .from(ivrFlowVersions)
      .leftJoin(users, eq(users.id, ivrFlowVersions.createdBy))
      .where(eq(ivrFlowVersions.flowId, flow.id))
      .orderBy(desc(ivrFlowVersions.version)),
    db
      .select({ e164: phoneNumbers.e164 })
      .from(phoneNumbers)
      .where(and(eq(phoneNumbers.ivrFlowId, flow.id), eq(phoneNumbers.tenantId, tenant.id))),
  ]);

  return (
    <>
      <PageHeader
        title={flow.name}
        description={flow.description ?? undefined}
        actions={
          <Link href="/dashboard/flows" className="text-sm text-indigo-700 hover:underline">
            All call flows
          </Link>
        }
      />

      <div className="mb-6 flex flex-wrap items-center gap-3 text-sm">
        {flow.publishedVersion === null ? (
          <Badge tone="amber">Draft: callers cannot reach this flow</Badge>
        ) : (
          <Badge tone="green">Live: version {flow.publishedVersion}</Badge>
        )}
        <span className="text-slate-500">
          {assigned.length === 0
            ? 'Not attached to a phone number yet.'
            : `Used by ${assigned.map((entry) => entry.e164).join(', ')}`}
        </span>
      </div>

      <div className="space-y-6">
        <Card
          title="Version history"
          description="Every save is an immutable snapshot. Publishing a version is what callers get; taking it offline rejects new calls."
        >
          <Table>
            <thead>
              <tr>
                <Th>Version</Th>
                <Th>Saved</Th>
                <Th>By</Th>
                <Th>Status</Th>
                <Th />
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {versions.map((entry) => (
                <tr key={entry.version}>
                  <Td>{entry.version}</Td>
                  <Td>{formatDateTime(entry.createdAt, tenant.timezone)}</Td>
                  <Td>{entry.author ?? '-'}</Td>
                  <Td>
                    {entry.version === flow.publishedVersion ? (
                      <Badge tone="green">Live</Badge>
                    ) : null}
                  </Td>
                  <Td>
                    {manage && entry.version !== flow.publishedVersion ? (
                      <ActionForm
                        action={publishVersionAction}
                        submitLabel="Make live"
                        variant="secondary"
                        inline
                      >
                        <input type="hidden" name="flowId" value={flow.id} />
                        <input type="hidden" name="version" value={entry.version} />
                      </ActionForm>
                    ) : null}
                  </Td>
                </tr>
              ))}
            </tbody>
          </Table>
          {manage && flow.publishedVersion !== null ? (
            <div className="mt-4">
              <ActionForm
                action={publishVersionAction}
                submitLabel="Take offline"
                variant="danger"
                confirm="Take this flow offline? Calls to its numbers will be rejected."
                inline
              >
                <input type="hidden" name="flowId" value={flow.id} />
                <input type="hidden" name="version" value="none" />
              </ActionForm>
            </div>
          ) : null}
        </Card>

        {manage ? (
          <Card title="Name and description">
            <ActionForm action={renameFlowAction} submitLabel="Save" className="max-w-md">
              <input type="hidden" name="flowId" value={flow.id} />
              <Field label="Name">
                <input
                  name="name"
                  defaultValue={flow.name}
                  required
                  maxLength={60}
                  className={inputClass}
                />
              </Field>
              <Field label="Description">
                <input
                  name="description"
                  defaultValue={flow.description ?? ''}
                  maxLength={200}
                  className={inputClass}
                />
              </Field>
            </ActionForm>
          </Card>
        ) : null}
      </div>
    </>
  );
}

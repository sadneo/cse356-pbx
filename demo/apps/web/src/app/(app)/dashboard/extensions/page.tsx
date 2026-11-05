import { ActionForm } from '@/components/action-form';
import { PageControls } from '@/components/page-controls';
import {
  Badge,
  Card,
  EmptyState,
  Field,
  Mono,
  PageHeader,
  Table,
  Td,
  Th,
  inputClass,
  selectClass,
} from '@/components/ui';
import { canManage, requireTenantAuth } from '@/lib/auth/guard';
import { parseListPage } from '@/lib/pagination';
import { listExtensions } from '@/lib/v1/services/extensions';
import {
  createExtensionAction,
  deleteExtensionAction,
  resetExtensionPasswordAction,
  setExtensionEnabledAction,
  updateCallHandlingAction,
} from './actions';

export default async function ExtensionsPage({
  searchParams,
}: {
  searchParams: Promise<{ page?: string; size?: string }>;
}) {
  const { tenant, role } = await requireTenantAuth();
  const manage = canManage(role);
  const list = parseListPage(await searchParams);
  const result = await listExtensions(tenant.id, list);
  const rows = result.rows;

  return (
    <>
      <PageHeader
        title="Extensions"
        description="Staff phones, softphones and the browser test phone. Each extension is a SIP account that rings when a call flow transfers to it. Dial *98 from a registered phone to hear voicemail."
      />

      <div className="space-y-6">
        <Card>
          {rows.length === 0 ? (
            <EmptyState>No extensions yet. Add one below.</EmptyState>
          ) : (
            <Table>
              <thead>
                <tr>
                  <Th>Number</Th>
                  <Th>SIP username</Th>
                  <Th>Name</Th>
                  <Th>Status</Th>
                  <Th>{manage ? 'Actions' : ''}</Th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {rows.map((row) => (
                  <tr key={row.id}>
                    <Td className="font-mono">{row.number}</Td>
                    <Td className="font-mono text-xs">{row.sipUsername}</Td>
                    <Td>{row.displayName}</Td>
                    <Td>
                      <Badge tone={row.enabled ? 'green' : 'slate'}>
                        {row.enabled ? 'Enabled' : 'Disabled'}
                      </Badge>
                    </Td>
                    <Td>
                      {manage ? (
                        <div className="flex flex-wrap items-start gap-2">
                          <ActionForm
                            action={resetExtensionPasswordAction}
                            submitLabel="Reset password"
                            variant="secondary"
                            confirm={`Generate a new password for extension ${row.number}? The old one stops working.`}
                            inline
                          >
                            <input type="hidden" name="id" value={row.id} />
                          </ActionForm>
                          <ActionForm
                            action={setExtensionEnabledAction}
                            submitLabel={row.enabled ? 'Disable' : 'Enable'}
                            variant="secondary"
                            inline
                          >
                            <input type="hidden" name="id" value={row.id} />
                            <input type="hidden" name="enabled" value={String(!row.enabled)} />
                          </ActionForm>
                          <ActionForm
                            action={deleteExtensionAction}
                            submitLabel="Delete"
                            variant="danger"
                            confirm={`Delete extension ${row.number}?`}
                            inline
                          >
                            <input type="hidden" name="id" value={row.id} />
                          </ActionForm>
                        </div>
                      ) : null}
                    </Td>
                  </tr>
                ))}
              </tbody>
            </Table>
          )}
        </Card>

        {manage ? (
          <Card
            title="Add an extension"
            description="A random SIP password is generated and shown once."
          >
            <ActionForm
              action={createExtensionAction}
              submitLabel="Create extension"
              pendingLabel="Creating…"
              resetOnSuccess
              className="max-w-md"
            >
              <Field label="Extension number" hint="2 to 6 digits, for example 101.">
                <input
                  name="number"
                  inputMode="numeric"
                  pattern="[0-9]{2,6}"
                  required
                  className={inputClass}
                />
              </Field>
              <Field label="Name" hint="Shown to people you call, for example Kitchen.">
                <input name="displayName" required maxLength={60} className={inputClass} />
              </Field>
            </ActionForm>
          </Card>
        ) : null}

        {manage
          ? rows.map((row) => (
              <Card
                key={`handling-${row.id}`}
                title={`Call handling · ${row.number} ${row.displayName}`}
                description="Forwarding, simultaneous ring to extra numbers, and the voicemail box reached with *98."
              >
                <ActionForm
                  action={updateCallHandlingAction}
                  submitLabel="Save call handling"
                  className="max-w-lg space-y-3"
                >
                  <input type="hidden" name="id" value={row.id} />
                  <label className="flex items-center gap-2 text-sm text-slate-700">
                    <input
                      type="checkbox"
                      name="voicemailEnabled"
                      value="true"
                      defaultChecked={row.voicemailEnabled}
                    />
                    Voicemail box
                  </label>
                  <Field label="Forward when">
                    <select
                      name="forwardMode"
                      defaultValue={row.forwardMode}
                      className={selectClass}
                    >
                      <option value="none">Do not forward</option>
                      <option value="always">Always</option>
                      <option value="busy">When busy</option>
                      <option value="no_answer">When unanswered</option>
                    </select>
                  </Field>
                  <Field label="Forward to">
                    <select
                      name="forwardTargetKind"
                      defaultValue={row.forwardTargetKind ?? ''}
                      className={selectClass}
                    >
                      <option value="">Not set</option>
                      <option value="extension">Another extension</option>
                      <option value="external">External number</option>
                    </select>
                  </Field>
                  <Field
                    label="Forward destination"
                    hint="Extension number, or E.164 such as +15551239999."
                  >
                    <input
                      name="forwardTarget"
                      defaultValue={row.forwardTarget ?? ''}
                      maxLength={20}
                      className={inputClass}
                    />
                  </Field>
                  <Field
                    label="Simultaneous ring"
                    hint="Extra E.164 numbers that ring with this extension, separated by commas."
                  >
                    <input
                      name="ringNumbers"
                      defaultValue={row.ringNumbers.join(', ')}
                      className={inputClass}
                    />
                  </Field>
                </ActionForm>
              </Card>
            ))
          : null}

        <PageControls
          pathname="/dashboard/extensions"
          query={new URLSearchParams()}
          page={result.page}
          pageSize={result.pageSize}
          total={result.total}
          noun="extensions"
          labels="pages"
        />

        <Card title="Connecting a phone">
          <dl className="grid gap-x-6 gap-y-2 text-sm sm:grid-cols-[10rem_1fr]">
            <dt className="text-slate-500">Username</dt>
            <dd>
              the SIP username in the table, for example <Mono>101</Mono> on the demo account
            </dd>
            <dt className="text-slate-500">Domain / realm</dt>
            <dd>
              <Mono>{tenant.sipDomain}</Mono>
            </dd>
            <dt className="text-slate-500">Server</dt>
            <dd>your platform address, UDP or TCP port 5060</dd>
            <dt className="text-slate-500">Codecs</dt>
            <dd>G.711 (PCMU/PCMA), Opus, G.729, G.723.1</dd>
          </dl>
        </Card>
      </div>
    </>
  );
}

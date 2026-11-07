import { ActionForm } from "@/components/action-form";
import { PageControls } from "@/components/page-controls";
import {
  Card,
  EmptyState,
  Field,
  PageHeader,
  Table,
  Td,
  Th,
  formatDateTime,
  inputClass,
} from "@/components/ui";
import { canManage, requireTenantAuth } from "@/lib/auth/guard";
import { parseListPage } from "@/lib/pagination";
import { listBlocklist } from "@/lib/v1/services/blocklist";
import { addBlockedCallerAction, removeBlockedCallerAction } from "./actions";

export default async function BlocklistPage({
  searchParams,
}: {
  searchParams: Promise<{ page?: string; size?: string }>;
}) {
  const { tenant, role } = await requireTenantAuth();
  const manage = canManage(role);
  const list = parseListPage(await searchParams);
  const result = await listBlocklist(tenant.id, list);
  const rows = result.rows;

  return (
    <>
      <PageHeader
        title="Blocklist"
        description="Inbound callers on this list are rejected with SIP 603 before the call rings anyone."
      />
      <div className="space-y-6">
        <Card>
          {rows.length === 0 ? (
            <EmptyState>No blocked callers.</EmptyState>
          ) : (
            <Table>
              <thead>
                <tr>
                  <Th>Number</Th>
                  <Th>Added</Th>
                  <Th>{manage ? "Actions" : ""}</Th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {rows.map((row) => (
                  <tr key={row.id}>
                    <Td className="font-mono">{row.callerE164}</Td>
                    <Td>
                      {row.createdAt
                        ? formatDateTime(new Date(row.createdAt), tenant.timezone)
                        : ""}
                    </Td>
                    <Td>
                      {manage ? (
                        <ActionForm
                          action={removeBlockedCallerAction}
                          submitLabel="Unblock"
                          variant="danger"
                          confirm={`Unblock ${row.callerE164}?`}
                          inline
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

        {manage ? (
          <Card title="Block a caller" description="Use E.164, for example +15551239999.">
            <ActionForm
              action={addBlockedCallerAction}
              submitLabel="Block number"
              pendingLabel="Saving…"
              resetOnSuccess
              className="max-w-md"
            >
              <Field label="Caller number">
                <input name="callerE164" required className={inputClass} />
              </Field>
            </ActionForm>
          </Card>
        ) : null}
      </div>
      <PageControls
        pathname="/dashboard/blocklist"
        query={new URLSearchParams()}
        page={result.page}
        pageSize={result.pageSize}
        total={result.total}
        noun="callers"
      />
    </>
  );
}

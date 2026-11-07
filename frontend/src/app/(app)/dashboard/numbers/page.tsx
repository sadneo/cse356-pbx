import { asc, eq, getDatabase, ivrFlows } from "@pbx/db";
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
  inputBase,
  inputClass,
  selectBase,
  selectClass,
} from "@/components/ui";
import { canManage, requireTenantAuth } from "@/lib/auth/guard";
import { parseListPage } from "@/lib/pagination";
import { listNumbers } from "@/lib/v1/services/numbers";
import { createNumberAction, deleteNumberAction, updateNumberAction } from "./actions";
import { ReleasedHint } from "./released-hint";
import { SearchBuy } from "./search-buy";

export default async function NumbersPage({
  searchParams,
}: {
  searchParams: Promise<{ page?: string; size?: string }>;
}) {
  const { tenant, role } = await requireTenantAuth();
  const manage = canManage(role);
  const db = getDatabase();
  const list = parseListPage(await searchParams);

  const [numbersPage, flows] = await Promise.all([
    listNumbers(tenant.id, list),
    db.select().from(ivrFlows).where(eq(ivrFlows.tenantId, tenant.id)).orderBy(asc(ivrFlows.name)),
  ]);
  const numbers = numbersPage.rows;

  const flowOptions = flows.map((flow) => (
    <option key={flow.id} value={flow.id}>
      {flow.name}
      {flow.publishedVersion === null ? " (not published)" : ""}
    </option>
  ));

  return (
    <>
      <PageHeader
        title="Phone numbers"
        description="Business numbers that callers dial. Each number runs a call flow. A number must be published to a flow version before callers can reach it."
      />

      <div className="space-y-6">
        <Card>
          {numbers.length === 0 ? (
            <EmptyState>No numbers yet. Add the number your customers call.</EmptyState>
          ) : (
            <Table>
              <thead>
                <tr>
                  <Th>Number</Th>
                  <Th>Label and call flow</Th>
                  <Th>{manage ? "Remove" : ""}</Th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {numbers.map((number) => (
                  <tr key={number.id}>
                    <Td className="whitespace-nowrap font-mono">
                      {number.e164}
                      {number.releasedAt ? <ReleasedHint /> : null}
                    </Td>
                    <Td>
                      {manage ? (
                        <ActionForm
                          action={updateNumberAction}
                          submitLabel="Save"
                          variant="secondary"
                          inline
                        >
                          <input type="hidden" name="id" value={number.id} />
                          <input
                            name="label"
                            defaultValue={number.label}
                            aria-label="Label"
                            placeholder="Label"
                            maxLength={60}
                            className={`${inputBase} w-44`}
                          />
                          <select
                            name="flowId"
                            defaultValue={number.flowId ?? ""}
                            aria-label="Call flow"
                            className={`${selectBase} w-64 py-2`}
                          >
                            <option value="">No call flow (calls are rejected)</option>
                            {flowOptions}
                          </select>
                        </ActionForm>
                      ) : (
                        <span>
                          {number.label}{" "}
                          {flows.find((flow) => flow.id === number.flowId)?.name ?? ""}
                        </span>
                      )}
                    </Td>
                    <Td>
                      {manage ? (
                        <ActionForm
                          action={deleteNumberAction}
                          submitLabel="Remove"
                          variant="danger"
                          confirm={`Remove ${number.e164}? Callers will no longer reach your business on this number.`}
                          inline
                        >
                          <input type="hidden" name="id" value={number.id} />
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
          <Card
            title="Search and buy"
            description="Country, area code, and kind search the DID provider. Local 555 stock is used when the provider key is unset."
          >
            <SearchBuy
              flows={flows.map((flow) => ({
                id: flow.id,
                name: flow.name,
                publishedVersion: flow.publishedVersion,
              }))}
            />
          </Card>
        ) : null}

        {manage ? (
          <Card
            title="Add a development number"
            description="Registers an E.164 on this account without buying from the provider. Use this for SIPp and local tests."
          >
            <ActionForm
              action={createNumberAction}
              submitLabel="Add number"
              pendingLabel="Adding…"
              resetOnSuccess
              className="max-w-md"
            >
              <Field label="Phone number" hint="For example +1 555 123 4567.">
                <input name="e164" inputMode="tel" required className={inputClass} />
              </Field>
              <Field label="Label">
                <input name="label" maxLength={60} placeholder="Main line" className={inputClass} />
              </Field>
              <Field label="Call flow">
                <select name="flowId" defaultValue="" className={selectClass}>
                  <option value="">No call flow yet</option>
                  {flowOptions}
                </select>
              </Field>
            </ActionForm>
          </Card>
        ) : null}
      </div>
      <PageControls
        pathname="/dashboard/numbers"
        query={new URLSearchParams()}
        page={numbersPage.page}
        pageSize={numbersPage.pageSize}
        total={numbersPage.total}
        noun="numbers"
        labels="pages"
      />
    </>
  );
}

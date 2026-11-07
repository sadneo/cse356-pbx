import { ActionForm } from "@/components/action-form";
import { PageControls } from "@/components/page-controls";
import {
  Badge,
  Card,
  EmptyState,
  PageHeader,
  Table,
  Td,
  Th,
  formatDateTime,
} from "@/components/ui";
import { canManage, requireTenantAuth } from "@/lib/auth/guard";
import { parseListPage } from "@/lib/pagination";
import { listInvoices } from "@/lib/v1/services/accounts";
import { payInvoiceAction } from "./actions";

function usd(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

function statusTone(status: string): "green" | "amber" | "red" | "slate" {
  if (status === "paid") return "green";
  if (status === "open") return "amber";
  if (status === "past_due") return "red";
  return "slate";
}

export default async function InvoicesPage({
  searchParams,
}: {
  searchParams: Promise<{ page?: string; size?: string }>;
}) {
  const { tenant, role } = await requireTenantAuth();
  const manage = canManage(role);
  const list = parseListPage(await searchParams);
  const result = await listInvoices(tenant.id, list);
  const invoices = result.rows;

  return (
    <>
      <PageHeader
        title="Invoices"
        description={`7-day billing for ${tenant.name}. Recurring charges are paid in advance; usage of the previous period is itemized by call. Times are shown in ${tenant.timezone}.`}
      />
      <div className="space-y-6">
        {invoices.length === 0 ? (
          <Card>
            <EmptyState>No invoices yet.</EmptyState>
          </Card>
        ) : (
          invoices.map((invoice) => (
            <Card
              key={invoice.id}
              title={`${usd(invoice.totalCents)} · ${invoice.status.replace("_", " ")}`}
              description={
                invoice.periodStartsAt && invoice.periodEndsAt
                  ? `Period ${formatDateTime(new Date(invoice.periodStartsAt), tenant.timezone)} – ${formatDateTime(new Date(invoice.periodEndsAt), tenant.timezone)}`
                  : invoice.dueAt
                    ? `Due ${formatDateTime(new Date(invoice.dueAt), tenant.timezone)}`
                    : undefined
              }
            >
              <div className="mb-3 flex flex-wrap items-center gap-2 text-sm">
                <Badge tone={statusTone(invoice.status)}>{invoice.status}</Badge>
                {invoice.paidAt ? (
                  <span className="text-slate-500">
                    Paid {formatDateTime(new Date(invoice.paidAt), tenant.timezone)}
                  </span>
                ) : invoice.dueAt ? (
                  <span className="text-slate-500">
                    Due {formatDateTime(new Date(invoice.dueAt), tenant.timezone)}
                  </span>
                ) : null}
                {manage && (invoice.status === "open" || invoice.status === "past_due") ? (
                  <ActionForm
                    action={payInvoiceAction}
                    submitLabel="Pay"
                    pendingLabel="Charging…"
                    inline
                  >
                    <input type="hidden" name="id" value={invoice.id} />
                  </ActionForm>
                ) : null}
              </div>
              {invoice.lines.length === 0 ? (
                <p className="text-sm text-slate-500">No line items.</p>
              ) : (
                <Table>
                  <thead>
                    <tr>
                      <Th>Description</Th>
                      <Th>Kind</Th>
                      <Th>Amount</Th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {invoice.lines.map((line) => (
                      <tr key={line.id}>
                        <Td>{line.description}</Td>
                        <Td className="text-xs uppercase tracking-wide text-slate-500">
                          {line.kind}
                        </Td>
                        <Td className="whitespace-nowrap">{usd(line.amountCents)}</Td>
                      </tr>
                    ))}
                  </tbody>
                </Table>
              )}
            </Card>
          ))
        )}
      </div>
      <PageControls
        pathname="/dashboard/invoices"
        query={new URLSearchParams()}
        page={result.page}
        pageSize={result.pageSize}
        total={result.total}
        noun="invoices"
      />
    </>
  );
}

import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { Alert, Button, Descriptions, Table, Tag, Typography } from "antd";
import type { PublicApiOutputs } from "@pbx/contracts/api";
import { orpc } from "../api.ts";
import { BillingTabs } from "../billing-tabs.tsx";
import { ErrorNotice, Page } from "../components.tsx";
import { useSubmission } from "../forms.tsx";
import { InvoiceStatus } from "../invoice-status.tsx";
import { payInvoice } from "../billing.ts";
import { date, dateTime, usd } from "../money.ts";

export const Route = createFileRoute("/_authenticated/billing_/invoices_/$id")({
  component: InvoiceDetail,
});

type Detail = PublicApiOutputs["invoices"]["get"];
type Item = Detail["items"][number];
type Attempt = Detail["attempts"][number];

const attemptTags: Record<Attempt["status"], { color: string; label: string }> = {
  pending: { color: "orange", label: "Processing" },
  requires_action: { color: "orange", label: "Authentication required" },
  succeeded: { color: "green", label: "Succeeded" },
  failed: { color: "red", label: "Failed" },
};

function InvoiceDetail() {
  const { actor } = Route.useRouteContext();
  const admin = actor.role === "admin";
  const { id } = Route.useParams();
  const queryClient = useQueryClient();
  const detail = useQuery({ ...orpc.invoices.get.queryOptions({ input: { id } }), enabled: admin });
  // Usage invoices itemize every call, so charges after the first page load on request.
  const moreCursor = detail.data?.nextItemsCursor ?? null;
  const more = useInfiniteQuery({
    ...orpc.invoices.items.infiniteOptions({
      input: (cursor: string) => ({ id, limit: 500, cursor }),
      initialPageParam: moreCursor ?? "",
      getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    }),
    enabled: moreCursor !== null,
  });
  const charges = [
    ...(detail.data?.items ?? []),
    ...(more.data?.pages.flatMap((page) => page.items) ?? []),
  ];
  const hasMoreCharges = moreCursor !== null && (more.isPending || more.hasNextPage);
  const { error, submit } = useSubmission();
  const pay = () =>
    submit(async () => {
      await payInvoice(id);
      await queryClient.invalidateQueries({ queryKey: orpc.invoices.key() });
      await queryClient.invalidateQueries({ queryKey: orpc.subscriptions.key() });
      await queryClient.invalidateQueries({ queryKey: orpc.account.key() });
    });
  const invoice = detail.data?.invoice;
  const latest = detail.data?.attempts[0];
  return (
    <Page>
      <BillingTabs admin={admin} pending={false} />
      <Link to="/billing/invoices">Back to invoices</Link>
      {!admin ? (
        <Typography.Text>Only a business administrator can view invoices.</Typography.Text>
      ) : (
        <>
          <ErrorNotice error={detail.error ?? error} />
          {invoice && (
            <>
              <Descriptions
                title="Invoice"
                column={1}
                size="small"
                bordered
                items={[
                  {
                    key: "status",
                    label: "Status",
                    children: <InvoiceStatus status={invoice.status} />,
                  },
                  { key: "amount", label: "Amount", children: usd(invoice.amountCents) },
                  {
                    key: "period",
                    label: "Billing period",
                    children: `${date(invoice.periodStart)} - ${date(invoice.periodEnd)}`,
                  },
                  ...(invoice.creditCents !== "0"
                    ? [
                        {
                          key: "credit",
                          label: "Prepaid call credit charged",
                          children: usd(invoice.creditCents),
                        },
                      ]
                    : []),
                  ...(invoice.usageDeductedCents !== "0"
                    ? [
                        {
                          key: "deducted",
                          label: "Calls deducted from prepaid credit",
                          children: usd(invoice.usageDeductedCents),
                        },
                      ]
                    : []),
                  { key: "issued", label: "Issued", children: dateTime(invoice.issuedAt) },
                  ...(invoice.paidAt
                    ? [{ key: "paid", label: "Paid", children: dateTime(invoice.paidAt) }]
                    : []),
                ]}
              />
              {invoice.status === "deferred" && (
                <Alert
                  type="info"
                  showIcon
                  title="This amount is below the $0.50 card minimum and will be added to your next renewal invoice."
                />
              )}
              {invoice.carriedToInvoiceId && (
                <Alert
                  type="info"
                  showIcon
                  title="This balance was moved to a later invoice."
                  description={
                    <Link to="/billing/invoices/$id" params={{ id: invoice.carriedToInvoiceId }}>
                      View that invoice
                    </Link>
                  }
                />
              )}
              {invoice.status === "open" && (
                <>
                  {latest?.status === "requires_action" && (
                    <Alert
                      type="warning"
                      showIcon
                      title="Your card requires additional authentication. Update your payment card on the Overview tab, then pay again."
                    />
                  )}
                  {latest?.status === "failed" && (
                    <Alert
                      type="warning"
                      showIcon
                      title="The last payment failed. Update your payment card on the Overview tab, then pay again."
                    />
                  )}
                  <div>
                    <Button type="primary" disabled={detail.isFetching} onClick={() => void pay()}>
                      Pay {usd(invoice.amountCents)} with saved card
                    </Button>
                  </div>
                </>
              )}
            </>
          )}
          <Typography.Title level={3}>Charges</Typography.Title>
          <Table
            rowKey="position"
            size="small"
            pagination={false}
            loading={detail.isPending}
            dataSource={charges.map((item, position) => ({ ...item, position }))}
            locale={{ emptyText: "No charges." }}
            columns={[
              {
                title: "Description",
                key: "description",
                render: (_, item: Item) =>
                  item.sourceInvoiceId ? (
                    <Link to="/billing/invoices/$id" params={{ id: item.sourceInvoiceId }}>
                      {item.description}
                    </Link>
                  ) : (
                    item.description
                  ),
              },
              { title: "Amount", dataIndex: "amountCents", render: (cents: string) => usd(cents) },
            ]}
          />
          <ErrorNotice error={more.error} />
          {hasMoreCharges && (
            <div>
              <Button disabled={more.isFetching} onClick={() => void more.fetchNextPage()}>
                Load more charges
              </Button>
            </div>
          )}
          <Typography.Text type="secondary">
            Call charges keep fractions of a cent; the invoice total is rounded down once.
          </Typography.Text>
          <Typography.Title level={3}>Payment attempts</Typography.Title>
          <Table
            rowKey="id"
            size="small"
            pagination={false}
            loading={detail.isPending}
            dataSource={detail.data?.attempts ?? []}
            locale={{ emptyText: "No payment attempts." }}
            columns={[
              { title: "Started", dataIndex: "createdAt", render: dateTime },
              { title: "Amount", dataIndex: "amountCents", render: (cents: string) => usd(cents) },
              {
                title: "Result",
                dataIndex: "status",
                render: (status: Attempt["status"]) => (
                  <Tag color={attemptTags[status].color}>{attemptTags[status].label}</Tag>
                ),
              },
              {
                title: "Finished",
                dataIndex: "finishedAt",
                render: (at: string | null) => (at ? dateTime(at) : "-"),
              },
            ]}
          />
        </>
      )}
    </Page>
  );
}

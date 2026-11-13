import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { Button, Flex, Table, Typography } from "antd";
import type { PublicApiOutputs } from "@pbx/contracts/api";
import { orpc } from "../api.ts";
import { BillingTabs } from "../billing-tabs.tsx";
import { ErrorNotice, Page } from "../components.tsx";
import { InvoiceStatus } from "../invoice-status.tsx";
import { date, usd } from "../money.ts";

export const Route = createFileRoute("/_authenticated/billing_/invoices")({
  component: Invoices,
});

type Invoice = PublicApiOutputs["invoices"]["list"]["items"][number];
const pageSize = 20;

function Invoices() {
  const { actor } = Route.useRouteContext();
  const admin = actor.role === "admin";
  const [offset, setOffset] = useState(0);
  const invoices = useQuery({
    ...orpc.invoices.list.queryOptions({ input: { limit: pageSize, offset } }),
    enabled: admin,
  });
  return (
    <Page>
      <BillingTabs admin={admin} pending={false} />
      {!admin ? (
        <Typography.Text>Only a business administrator can view invoices.</Typography.Text>
      ) : (
        <>
          <ErrorNotice error={invoices.error} />
          <Table
            rowKey="id"
            pagination={false}
            loading={invoices.isPending}
            dataSource={invoices.data?.items ?? []}
            locale={{ emptyText: "No invoices yet." }}
            columns={[
              { title: "Issued", dataIndex: "issuedAt", render: date },
              {
                title: "Billing period",
                key: "period",
                render: (_, invoice: Invoice) =>
                  `${date(invoice.periodStart)} - ${date(invoice.periodEnd)}`,
              },
              {
                title: "Amount",
                dataIndex: "amountCents",
                render: (cents: string) => usd(cents),
              },
              {
                title: "Status",
                dataIndex: "status",
                render: (status: Invoice["status"]) => <InvoiceStatus status={status} />,
              },
              {
                title: "Details",
                dataIndex: "id",
                render: (id: string) => (
                  <Link to="/billing/invoices/$id" params={{ id }}>
                    View invoice
                  </Link>
                ),
              },
            ]}
          />
          <Flex gap="small">
            <Button
              disabled={offset === 0 || invoices.isFetching}
              onClick={() => setOffset(Math.max(0, offset - pageSize))}
            >
              Newer invoices
            </Button>
            <Button
              disabled={(invoices.data?.nextOffset ?? null) === null || invoices.isFetching}
              onClick={() => setOffset(invoices.data?.nextOffset ?? offset)}
            >
              Older invoices
            </Button>
          </Flex>
          <Typography.Text type="secondary">
            Card charges under $0.50 are added to the next renewal invoice instead of being charged
            on their own.
          </Typography.Text>
        </>
      )}
    </Page>
  );
}

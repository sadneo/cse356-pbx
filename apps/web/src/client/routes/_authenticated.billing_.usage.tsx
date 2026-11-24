import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { Alert, Button, Descriptions, Flex, Progress, Table, Typography } from "antd";
import type { PublicApiOutputs } from "@pbx/contracts/api";
import { orpc } from "../api.ts";
import { BillingTabs } from "../billing-tabs.tsx";
import { ErrorNotice, Page } from "../components.tsx";
import { date, dateTime, usd } from "../money.ts";

export const Route = createFileRoute("/_authenticated/billing_/usage")({ component: Usage });

type Leg = PublicApiOutputs["usage"]["legs"]["items"][number];
const pageSize = 50;
const kinds: Record<Leg["kind"], string> = {
  free: "Free",
  us: "US",
  intl: "International",
  toll_free_in: "Incoming toll-free",
};
const minutes = (seconds: number) => `${Math.floor(seconds / 60)}m ${seconds % 60}s`;

function Usage() {
  const { actor } = Route.useRouteContext();
  const admin = actor.role === "admin";
  const [offset, setOffset] = useState(0);
  const summary = useQuery({ ...orpc.usage.summary.queryOptions({ input: {} }), enabled: admin });
  const legs = useQuery({
    ...orpc.usage.legs.queryOptions({ input: { limit: pageSize, offset } }),
    enabled: admin,
  });
  const prepaid = useQuery(orpc.catalog.queryOptions({ input: {} })).data?.prepaid;
  const account = useQuery({ ...orpc.account.queryOptions({ input: {} }), enabled: !!prepaid });
  const current = summary.data;
  return (
    <Page>
      <BillingTabs admin={admin} pending={false} />
      {!admin ? (
        <Typography.Text>Only a business administrator can view usage charges.</Typography.Text>
      ) : (
        <>
          <ErrorNotice error={summary.error ?? legs.error} />
          {current && (
            <>
              <Descriptions
                title="Current billing period"
                column={1}
                size="small"
                bordered
                items={[
                  {
                    key: "period",
                    label: "Period",
                    children: `${date(current.periodStart)} - ${date(current.periodEnd)}`,
                  },
                  {
                    key: "included",
                    label: "Included US minutes",
                    children: (
                      <Flex vertical gap={4}>
                        <Progress
                          aria-label="Included US minutes used"
                          percent={
                            current.includedSeconds === 0
                              ? 0
                              : Math.round((current.usedSeconds / current.includedSeconds) * 100)
                          }
                        />
                        <span>
                          {minutes(current.usedSeconds)} used, {minutes(current.remainingSeconds)}{" "}
                          left of {minutes(current.includedSeconds)}
                        </span>
                      </Flex>
                    ),
                  },
                  {
                    key: "charges",
                    label: "Call charges so far",
                    children: usd(current.chargeCents),
                  },
                  ...(prepaid && account.data
                    ? [
                        {
                          key: "credit",
                          label: "Prepaid call credit",
                          children: usd(account.data.creditBalanceCents),
                        },
                      ]
                    : []),
                ]}
              />
              {(current.pendingLegs > 0 || current.reviewLegs > 0) && (
                <Alert
                  type="info"
                  showIcon
                  title={`${current.pendingLegs} recent call${current.pendingLegs === 1 ? "" : "s"} still being rated${
                    current.reviewLegs > 0 ? `, ${current.reviewLegs} under review` : ""
                  }. Totals may change.`}
                />
              )}
              <Typography.Text type="secondary">
                {prepaid
                  ? `Call charges are deducted from your prepaid credit as calls end. More credit is charged to your card when the balance drops below $${prepaid.topUpBelow}. Invoices list deducted calls without charging them again.`
                  : "Call charges are invoiced after each billing period ends."}
              </Typography.Text>
            </>
          )}
          <Typography.Title level={3}>Call charges</Typography.Title>
          <Table
            rowKey="id"
            size="small"
            pagination={false}
            loading={legs.isPending}
            dataSource={legs.data?.items ?? []}
            locale={{ emptyText: "No rated calls yet." }}
            columns={[
              { title: "Ended", dataIndex: "endedAt", render: dateTime },
              { title: "Called", dataIndex: "callee" },
              { title: "Type", dataIndex: "kind", render: (kind: Leg["kind"]) => kinds[kind] },
              {
                title: "Billed time",
                dataIndex: "billableSeconds",
                render: (seconds: number) => `${seconds}s`,
              },
              {
                title: "Included",
                dataIndex: "includedSeconds",
                render: (seconds: number) => `${seconds}s`,
              },
              { title: "Charge", dataIndex: "chargeCents", render: (cents: string) => usd(cents) },
              {
                title: "Invoice",
                key: "invoice",
                render: (_, leg: Leg) =>
                  leg.invoiceId ? (
                    <Link to="/billing/invoices/$id" params={{ id: leg.invoiceId }}>
                      View invoice
                    </Link>
                  ) : leg.prepaid ? (
                    "Deducted from credit"
                  ) : (
                    "Not yet invoiced"
                  ),
              },
            ]}
          />
          <Flex gap="small">
            <Button
              disabled={offset === 0 || legs.isFetching}
              onClick={() => setOffset(Math.max(0, offset - pageSize))}
            >
              Newer calls
            </Button>
            <Button
              disabled={(legs.data?.nextOffset ?? null) === null || legs.isFetching}
              onClick={() => setOffset(legs.data?.nextOffset ?? offset)}
            >
              Older calls
            </Button>
          </Flex>
        </>
      )}
    </Page>
  );
}

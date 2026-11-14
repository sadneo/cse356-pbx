import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { Alert, Button, Descriptions, Steps, Typography } from "antd";
import { useEffect } from "react";
import type { PublicApiOutputs } from "@pbx/contracts/api";
import { orpc } from "../api.ts";
import { ErrorNotice, Page } from "../components.tsx";
import { date } from "../money.ts";
import { payInvoice } from "../billing.ts";

export const Route = createFileRoute("/_authenticated/numbers_/orders_/$id")({
  component: NumberOrder,
});

type Status = PublicApiOutputs["numbers"]["orders"]["get"]["status"];
const finished: Status[] = ["active", "compensated", "needs_review"];
const steps: Status[] = ["pending_payment", "submitting", "processing", "routing", "active"];
const stepTitles = ["Payment", "Ordering", "Provider setup", "Connecting", "Ready"];

function NumberOrder() {
  const { actor } = Route.useRouteContext();
  const { id } = Route.useParams();
  const queryClient = useQueryClient();
  const order = useQuery({
    ...orpc.numbers.orders.get.queryOptions({ input: { id } }),
    enabled: actor.role === "admin",
    staleTime: 0,
    refetchInterval: (query) =>
      query.state.error || (query.state.data && finished.includes(query.state.data.status))
        ? false
        : 3_000,
  });
  const status = order.data?.status;
  const invoiceId = order.data?.billingInvoiceId;
  const payment = useMutation({
    mutationFn: async (id: string) => {
      await payInvoice(id);
    },
    onSuccess: async () => {
      await order.refetch();
      await queryClient.invalidateQueries({ queryKey: orpc.invoices.key() });
    },
  });
  useEffect(() => {
    if (status && finished.includes(status))
      void queryClient.invalidateQueries({ queryKey: orpc.numbers.list.key() });
  }, [status, queryClient]);
  const current = status ? steps.indexOf(status) : 0;
  return (
    <Page>
      <Typography.Title level={2}>Number purchase</Typography.Title>
      <Link to="/numbers">Back to phone numbers</Link>
      {actor.role !== "admin" ? (
        <Typography.Text>Only a business administrator can view number purchases.</Typography.Text>
      ) : (
        <>
          <ErrorNotice error={order.error ?? payment.error} />
          {order.data && (
            <>
              <Descriptions
                column={1}
                size="small"
                bordered
                items={[
                  { key: "number", label: "Number", children: order.data.number },
                  {
                    key: "kind",
                    label: "Type",
                    children: order.data.kind === "local" ? "Local" : "Toll-free",
                  },
                  ...(order.data.coverageEnd
                    ? [
                        {
                          key: "coverage",
                          label: "Paid through",
                          children: date(order.data.coverageEnd),
                        },
                      ]
                    : []),
                  ...(order.data.billingInvoiceId
                    ? [
                        {
                          key: "invoice",
                          label: "Invoice",
                          children: (
                            <Link
                              to="/billing/invoices/$id"
                              params={{ id: order.data.billingInvoiceId }}
                            >
                              View invoice
                            </Link>
                          ),
                        },
                      ]
                    : []),
                ]}
              />
              {current >= 0 && (
                <Steps
                  current={current}
                  status={status === "active" ? "finish" : "process"}
                  items={stepTitles.map((title) => ({ title }))}
                />
              )}
              <OrderMessage order={order.data} />
              {status === "pending_payment" && invoiceId && (
                <Button
                  type="primary"
                  loading={payment.isPending}
                  onClick={() => payment.mutate(invoiceId)}
                >
                  Complete payment
                </Button>
              )}
            </>
          )}
        </>
      )}
    </Page>
  );
}

function OrderMessage({ order }: { order: PublicApiOutputs["numbers"]["orders"]["get"] }) {
  switch (order.status) {
    case "pending_payment":
      return (
        <Alert
          type="warning"
          showIcon
          title="Waiting for payment. Complete payment below to authenticate your card or retry. If your card was declined, update it on the Billing page first."
        />
      );
    case "submitting":
    case "processing":
    case "routing":
      return (
        <Alert
          type="info"
          showIcon
          title="Setting up your number with the provider. This page updates automatically."
        />
      );
    case "active":
      return (
        <Alert
          type="success"
          showIcon
          title={`${order.number} is ready.`}
          description={<Link to="/numbers">Go to phone numbers</Link>}
        />
      );
    case "provider_failed":
      return (
        <Alert
          type="warning"
          showIcon
          title="The provider could not complete this number. Your payment is being refunded."
        />
      );
    case "compensated":
      return (
        <Alert
          type="info"
          showIcon
          title="This number could not be set up. Your payment was refunded or credited."
        />
      );
    case "needs_review":
      return (
        <Alert
          type="error"
          showIcon
          title="This purchase needs manual review. Contact support with the number above."
        />
      );
  }
}

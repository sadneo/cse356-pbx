import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { Alert, Button, Popconfirm, Table, Tag, Typography } from "antd";
import { z } from "zod";
import type { PublicApiOutputs } from "@pbx/contracts/api";
import { api, orpc } from "../api.ts";
import { BillingTabs } from "../billing-tabs.tsx";
import { ErrorNotice, Page } from "../components.tsx";
import { useAppForm, useSubmission } from "../forms.tsx";
import { date, usd } from "../money.ts";
import { payInvoice } from "../billing.ts";

export const Route = createFileRoute("/_authenticated/billing_/subscriptions")({
  component: Subscriptions,
});

type Subscription = PublicApiOutputs["subscriptions"]["list"]["items"][number];
type Purchase = PublicApiOutputs["subscriptions"]["purchase"];

const productLabels: Record<Subscription["product"], string> = {
  plan: "Base plan",
  extension: "Additional extensions",
  international_calling: "International calling",
  call_recording: "Call recording",
  local_number: "Local number",
  toll_free_number: "Toll-free number",
};

const statusTags = {
  pending_payment: { color: "orange", label: "Payment pending" },
  active: { color: "green", label: "Active" },
  cancel_scheduled: { color: "gold", label: "Ends at period end" },
  ended: { color: "default", label: "Ended" },
} as const;

function Subscriptions() {
  const { actor } = Route.useRouteContext();
  const admin = actor.role === "admin";
  const queryClient = useQueryClient();
  const subscriptions = useQuery({
    ...orpc.subscriptions.list.queryOptions({ input: {} }),
    enabled: admin,
  });
  const { error, submit } = useSubmission();
  const [changing, setChanging] = useState<string>();

  async function setRenewal(item: Subscription, renew: boolean) {
    setChanging(item.id);
    await submit(async () => {
      await api.subscriptions.update({ id: item.id, renew });
      await queryClient.invalidateQueries({ queryKey: orpc.subscriptions.key() });
    });
    setChanging(undefined);
  }

  return (
    <Page>
      <BillingTabs admin={admin} pending={false} />
      {!admin ? (
        <Typography.Text>Only a business administrator can manage subscriptions.</Typography.Text>
      ) : (
        <>
          <ErrorNotice error={subscriptions.error ?? error} />
          <Table
            rowKey="id"
            pagination={false}
            loading={subscriptions.isPending}
            dataSource={subscriptions.data?.items ?? []}
            locale={{ emptyText: "No subscriptions yet." }}
            columns={[
              {
                title: "Product",
                key: "product",
                render: (_, item: Subscription) =>
                  item.product === "extension"
                    ? `${productLabels.extension} (${item.quantity})`
                    : item.product === "local_number" || item.product === "toll_free_number"
                      ? `${productLabels[item.product]} ${item.resourceRef}`
                      : productLabels[item.product],
              },
              {
                title: "Current period regular price",
                key: "price",
                render: (_, item: Subscription) =>
                  item.quantity > 1
                    ? `$${item.unitPrice} x ${item.quantity} / 7 days`
                    : `$${item.unitPrice} / 7 days`,
              },
              {
                title: "Status",
                dataIndex: "status",
                render: (status: Subscription["status"]) => (
                  <Tag color={statusTags[status].color}>{statusTags[status].label}</Tag>
                ),
              },
              {
                title: "Current period ends",
                dataIndex: "periodEnd",
                render: date,
              },
              {
                title: "Invoice",
                dataIndex: "invoiceId",
                render: (id: string) => (
                  <Link to="/billing/invoices/$id" params={{ id }}>
                    View invoice
                  </Link>
                ),
              },
              {
                title: "Renewal",
                key: "renewal",
                render: (_, item: Subscription) => (
                  <RenewalAction
                    item={item}
                    busy={changing === item.id}
                    onChange={(renew) => void setRenewal(item, renew)}
                  />
                ),
              },
            ]}
          />
          <Typography.Text type="secondary">
            Renewals use the regular prices effective when each period starts. Stopping renewal
            keeps the item until its current period ends and is not refunded. Items other than the
            base plan renew only while the base plan renews.
          </Typography.Text>
          <PurchaseForm items={subscriptions.data?.items ?? []} />
        </>
      )}
    </Page>
  );
}

function RenewalAction({
  item,
  busy,
  onChange,
}: {
  item: Subscription;
  busy: boolean;
  onChange: (renew: boolean) => void;
}) {
  if (item.product === "local_number" || item.product === "toll_free_number")
    return <Link to="/numbers">Manage in Phone numbers</Link>;
  if (item.status === "ended") return <Typography.Text type="secondary">Ended</Typography.Text>;
  if (!item.renew)
    return (
      <Button size="small" loading={busy} onClick={() => onChange(true)}>
        Resume renewal
      </Button>
    );
  return (
    <Popconfirm
      title="Stop renewal?"
      description={
        item.product === "plan"
          ? "Your plan and every item that depends on it end when the current period ends."
          : "This item ends when the current period ends."
      }
      okText="Stop renewal"
      cancelText="Keep renewing"
      onConfirm={() => onChange(false)}
    >
      <Button size="small" danger loading={busy}>
        Stop renewal
      </Button>
    </Popconfirm>
  );
}

const products = ["plan", "extension", "international_calling", "call_recording"] as const;

function PurchaseForm({ items }: { items: Subscription[] }) {
  const queryClient = useQueryClient();
  const catalog = useQuery(orpc.catalog.queryOptions({ input: {}, refetchInterval: 15_000 }));
  const { error, submit } = useSubmission();
  const [result, setResult] = useState<Purchase>();
  const [requestId, setRequestId] = useState(() => crypto.randomUUID());
  const prices = catalog.data && {
    plan: catalog.data.plan.price,
    extension: catalog.data.extension,
    international_calling: catalog.data.addOns.internationalCalling,
    call_recording: catalog.data.addOns.callRecording,
  };
  const owned = new Set(
    items.filter((item) => item.status !== "ended").map((item) => item.product),
  );
  const sale = catalog.data?.flashSale;
  const renewal = sale && {
    plan: sale.regularPrices.plan.price,
    extension: sale.regularPrices.extension,
    international_calling: sale.regularPrices.internationalCalling,
    call_recording: sale.regularPrices.callRecording,
  };
  const form = useAppForm({
    defaultValues: { product: "extension" as string, quantity: "1" },
    validators: {
      onSubmit: z.object({
        product: z.enum(products),
        quantity: z.string().regex(/^[1-9]\d{0,2}$/, "Use a whole number from 1 to 999"),
      }),
    },
    onSubmit: ({ value }) =>
      submit(async () => {
        const product = z.enum(products).parse(value.product);
        const purchase = await api.subscriptions.purchase({
          requestId,
          product,
          quantity: product === "extension" ? Number(value.quantity) : 1,
        });
        setResult(purchase);
        setResult({
          ...purchase,
          billing: await payInvoice(purchase.billing.invoice.id, purchase.billing),
        });
        setRequestId(crypto.randomUUID());
        await queryClient.invalidateQueries({ queryKey: orpc.subscriptions.key() });
        await queryClient.invalidateQueries({ queryKey: orpc.invoices.key() });
      }),
  });
  return (
    <>
      <Typography.Title level={3}>Buy</Typography.Title>
      <Typography.Text type="secondary">
        The first charge is prorated to the end of the current billing period and charged to your
        saved card. Phone numbers are bought on the Phone numbers page.
      </Typography.Text>
      <ErrorNotice error={error ?? catalog.error} />
      <form.AppForm>
        <form.Form submit="Buy" pending="Buying...">
          <form.AppField name="product">
            {(field) => (
              <field.Select
                label="Product"
                disabled={!prices}
                options={products.map((product) => ({
                  value: product,
                  label: `${productLabels[product]}${prices ? (sale?.active ? ` - $0 this period; then $${renewal![product]} / 7 days` : ` - $${prices[product]} / 7 days`) : ""}${
                    product !== "extension" && owned.has(product) ? " (already subscribed)" : ""
                  }`,
                }))}
              />
            )}
          </form.AppField>
          <form.Subscribe selector={(state) => state.values.product}>
            {(product) =>
              product === "extension" && (
                <form.AppField name="quantity">
                  {(field) => <field.Input label="Quantity" type="number" required />}
                </form.AppField>
              )
            }
          </form.Subscribe>
        </form.Form>
      </form.AppForm>
      {result && <PurchaseOutcome result={result} />}
    </>
  );
}

function PurchaseOutcome({ result }: { result: Purchase }) {
  const { invoice, attempts } = result.billing;
  const latest = attempts[0];
  const link = (
    <Link to="/billing/invoices/$id" params={{ id: invoice.id }}>
      View invoice
    </Link>
  );
  if (invoice.status === "paid")
    return (
      <Alert
        type="success"
        showIcon
        title={`Purchased ${productLabels[result.subscription.product]}. Charged ${usd(invoice.amountCents)}.`}
        description={link}
      />
    );
  if (invoice.status === "deferred" || invoice.status === "carried_forward")
    return (
      <Alert
        type="info"
        showIcon
        title={`Purchased ${productLabels[result.subscription.product]}.`}
        description={
          <>
            The prorated charge of {usd(invoice.exactAmountCents)} is below the $0.50 card minimum,
            so it will be added to your next renewal invoice. {link}
          </>
        }
      />
    );
  return (
    <Alert
      type="warning"
      showIcon
      title="The purchase is waiting for payment."
      description={
        <>
          {latest?.status === "requires_action"
            ? "Complete card authentication by paying the invoice."
            : latest?.status === "failed"
              ? "The card payment failed. Update your payment card on the Overview tab, then pay the invoice."
              : "The payment is still processing. Check the invoice for the result."}{" "}
          {link}
        </>
      }
    />
  );
}

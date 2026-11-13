import { useCallback, useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { Alert, Button, Card, Descriptions, Flex, Input, Table, Tag, Typography } from "antd";
import type { PublicApiOutputs } from "@pbx/contracts/api";
import { api, orpc } from "../api.ts";
import { loadStripe, type CardElement, type Stripe } from "../billing.ts";
import { completeSetup } from "../billing-flow.ts";
import { BillingTabs } from "../billing-tabs.tsx";
import { ErrorNotice } from "../components.tsx";

export const Route = createFileRoute("/_authenticated/billing")({ component: Billing });

const statusTags = {
  pending: { color: "orange", label: "Pending" },
  active: { color: "green", label: "Active" },
  past_due: { color: "red", label: "Past due" },
} as const;

function Billing() {
  const { actor } = Route.useRouteContext();
  const account = useQuery(orpc.account.queryOptions({ input: {}, staleTime: 0 }));
  const catalog = useQuery(orpc.catalog.queryOptions({ input: {} }));
  const plan = catalog.data?.plan;
  const [editing, setEditing] = useState(false);
  const { refetch } = account;
  const reconciled = useCallback(() => {
    void refetch();
  }, [refetch]);
  const status = account.data?.status;
  return (
    <Flex vertical gap="large" className="billing">
      <div>
        <BillingTabs admin={actor.role === "admin"} pending={status === "pending"} />
        <Typography.Text type="secondary">Manage your plan and payment card.</Typography.Text>
      </div>
      <ErrorNotice error={account.error ?? catalog.error} />
      <Card
        title={
          <Flex align="center" gap="small">
            Current plan
            {status && (
              <Tag role="status" color={statusTags[status].color}>
                <span className="visually-hidden">Billing status: </span>
                {statusTags[status].label}
              </Tag>
            )}
          </Flex>
        }
        extra={
          <Button
            type="link"
            size="small"
            loading={account.isFetching}
            onClick={() => void account.refetch()}
          >
            Refresh billing status
          </Button>
        }
        loading={account.isPending || catalog.isPending}
      >
        <Flex vertical gap="small">
          {plan && (
            <>
              <Flex align="baseline" gap="small">
                <span className="price">${plan.price}</span>
                <Typography.Text type="secondary">/ 7 days</Typography.Text>
              </Flex>
              <Typography.Text>
                {plan.includedExtensions} extensions, {plan.includedUsMinutes} shared US minutes
              </Typography.Text>
            </>
          )}
          <Typography.Text type="secondary">
            The first payment is prorated to the end of the billing period.
          </Typography.Text>
          {account.data && (
            <Typography.Text type="secondary">
              Business timezone: {account.data.timezone}
            </Typography.Text>
          )}
        </Flex>
      </Card>
      {status === "past_due" && (
        <Alert
          type="warning"
          showIcon
          title="Payment is past due. Saving a card alone does not settle overdue invoices."
          description={
            actor.role === "admin" ? (
              <Link to="/billing/invoices">Pay open invoices</Link>
            ) : (
              "Ask your administrator to pay the open invoices."
            )
          }
        />
      )}
      {status && (
        <Card title="Payment method">
          {actor.role !== "admin" ? (
            <Typography.Text>
              {status === "pending"
                ? "Ask your administrator to finish payment setup."
                : "Only a business administrator can manage the payment card."}
            </Typography.Text>
          ) : status === "pending" || editing ? (
            <CardSetup replace={editing} onReconciled={reconciled} />
          ) : (
            <Flex vertical gap="middle" align="start">
              <Typography.Text type="secondary">
                Your saved card is charged for each billing period.
              </Typography.Text>
              <Button onClick={() => setEditing(true)}>Update payment card</Button>
            </Flex>
          )}
        </Card>
      )}
      {catalog.data && <PriceList catalog={catalog.data} />}
    </Flex>
  );
}

function PriceList({ catalog }: { catalog: PublicApiOutputs["catalog"] }) {
  const [query, setQuery] = useState("");
  const search = query.trim().toLowerCase().replace(/^\+/, "");
  const destinations = catalog.destinations.filter(
    (row) =>
      !search || row.destination.toLowerCase().includes(search) || row.prefix.startsWith(search),
  );
  return (
    <Card title="Price list">
      <Flex vertical gap="middle">
        <Typography.Text type="secondary">
          Recurring prices are per 7-day billing period and prorated when bought mid-period. Calls
          are billed after each period: at least 30 seconds, then per started 6 seconds.
        </Typography.Text>
        <Descriptions
          column={1}
          size="small"
          bordered
          items={[
            { key: "extension", label: "Additional extension", children: `$${catalog.extension}` },
            { key: "local", label: "Local number", children: `$${catalog.phoneNumbers.local}` },
            {
              key: "tollFree",
              label: "Toll-free number",
              children: `$${catalog.phoneNumbers.tollFree}`,
            },
            {
              key: "intl",
              label: "International calling add-on",
              children: `$${catalog.addOns.internationalCalling}`,
            },
            {
              key: "recording",
              label: "Call recording add-on",
              children: `$${catalog.addOns.callRecording}`,
            },
            {
              key: "us",
              label: "US calls after included minutes",
              children: `$${catalog.usage.usPerMinute} / min`,
            },
            {
              key: "tollFreeIn",
              label: "Incoming toll-free calls",
              children: `$${catalog.usage.incomingTollFreePerMinute} / min`,
            },
          ]}
        />
        <Input.Search
          aria-label="Search destinations"
          placeholder="Search by country or prefix"
          allowClear
          onChange={(event) => setQuery(event.target.value)}
        />
        <Table
          rowKey="prefix"
          size="small"
          dataSource={destinations}
          pagination={{ pageSize: 10, showSizeChanger: false }}
          columns={[
            { title: "Destination", dataIndex: "destination" },
            { title: "Prefix", dataIndex: "prefix", render: (prefix: string) => `+${prefix}` },
            {
              title: "Region",
              dataIndex: "region",
              render: (region: string) =>
                region === "us" ? "US" : "International (add-on required)",
            },
            {
              title: "Price per minute",
              dataIndex: "pricePerMinute",
              render: (price: string) => `$${price}`,
            },
          ]}
        />
      </Flex>
    </Card>
  );
}

function CardSetup({ replace, onReconciled }: { replace: boolean; onReconciled: () => void }) {
  const target = useRef<HTMLDivElement>(null);
  const current = useRef<{
    stripe: Stripe;
    card: CardElement;
    setup: PublicApiOutputs["setupIntents"]["create"];
    verified: boolean;
  }>(undefined);
  const [request, setRequest] = useState({ replace });
  const [busy, setBusy] = useState(true);
  const [ready, setReady] = useState(false);
  const [cardComplete, setCardComplete] = useState(false);
  const [verified, setVerified] = useState(false);
  const [result, setResult] = useState<PublicApiOutputs["setupIntents"]["complete"]>();
  const [error, setError] = useState<unknown>();

  useEffect(() => {
    let canceled = false;
    let card: CardElement | undefined;
    current.current = undefined;
    void (async () => {
      const factory = await loadStripe();
      if (canceled) return;
      const setup = await api.setupIntents.create(request);
      if (canceled) return;
      const stripe = factory(setup.publishableKey);
      const retrieved = await stripe.retrieveSetupIntent(setup.clientSecret);
      if (retrieved.error) throw new Error(retrieved.error.message);
      if (canceled) return;
      card = stripe.elements().create("card");
      card.on("change", (event) => {
        setCardComplete(event.complete);
        setError(event.error ? new Error(event.error.message) : undefined);
      });
      card.mount(target.current!);
      const alreadyVerified = retrieved.setupIntent?.status === "succeeded";
      current.current = { stripe, card, setup, verified: alreadyVerified };
      setVerified(alreadyVerified);
      setReady(true);
      if (alreadyVerified) {
        const completed = await completeSetup(
          stripe,
          setup.setupIntentId,
          api.setupIntents.complete,
        );
        if (!canceled) {
          setResult(completed);
          onReconciled();
        }
      }
    })()
      .catch((cause: unknown) => {
        if (!canceled) setError(cause);
      })
      .finally(() => {
        if (!canceled) setBusy(false);
      });
    return () => {
      canceled = true;
      current.current = undefined;
      card?.destroy();
    };
  }, [request, onReconciled]);

  function restart(replace: boolean) {
    setBusy(true);
    setReady(false);
    setCardComplete(false);
    setVerified(false);
    setResult(undefined);
    setError(undefined);
    setRequest({ replace });
  }

  async function submit(confirmCard: boolean) {
    const session = current.current;
    if (!session || busy) return;
    setBusy(true);
    setError(undefined);
    try {
      if (confirmCard && !session.verified) {
        const confirmation = await session.stripe.confirmCardSetup(session.setup.clientSecret, {
          payment_method: { card: session.card },
        });
        if (confirmation.error) throw new Error(confirmation.error.message);
        session.verified = true;
        setVerified(true);
      }
      setResult(
        await completeSetup(session.stripe, session.setup.setupIntentId, api.setupIntents.complete),
      );
      onReconciled();
    } catch (cause) {
      setError(cause);
    } finally {
      setBusy(false);
    }
  }

  const newCard = result?.nextAction?.type === "new_card";
  const failedToLoad = error !== undefined && !ready && !busy;
  return (
    <form
      aria-label="Payment card"
      aria-busy={busy}
      onSubmit={(event) => {
        event.preventDefault();
        void submit(true);
      }}
    >
      <Flex vertical gap="middle">
        <Typography.Text>
          {replace
            ? "Enter a new card. Your current card stays on file until the new one is verified."
            : "Add a card to activate your plan. Your first payment will be prorated."}
        </Typography.Text>
        <div
          role="group"
          aria-label="Secure card details"
          aria-describedby="card-help"
          ref={target}
        />
        <ErrorNotice error={error} />
        <Typography.Text type="secondary" role="status" className="status-line">
          {busy
            ? "Contacting the payment gateway. Complete any authentication prompt and wait..."
            : newCard
              ? "The payment was declined. Choose Use a different card to try a new card."
              : result?.status === "active"
                ? "Payment confirmed. Billing is active."
                : result?.status === "past_due"
                  ? "Card saved. Your account is still past due."
                  : verified
                    ? "Card verified. Payment is pending; check payment status to continue."
                    : ""}
        </Typography.Text>
        <Button
          type="primary"
          htmlType="submit"
          block
          loading={busy}
          disabled={busy || !ready || !cardComplete || verified || newCard}
        >
          Save payment card
        </Button>
        {(verified || newCard || failedToLoad) && (
          <Flex wrap gap="small">
            {verified && !newCard && (
              <Button disabled={busy || !ready} onClick={() => void submit(false)}>
                Check payment status
              </Button>
            )}
            {failedToLoad && (
              <Button disabled={busy} onClick={() => restart(false)}>
                Retry existing setup
              </Button>
            )}
            <Button disabled={busy} onClick={() => restart(true)}>
              Use a different card
            </Button>
          </Flex>
        )}
        <Typography.Text type="secondary" className="fine-print" id="card-help">
          Card details go directly to the payment gateway. By saving your card, you authorize the
          prorated first payment and future plan payments.
        </Typography.Text>
      </Flex>
    </form>
  );
}

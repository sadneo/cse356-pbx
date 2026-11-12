import { useCallback, useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { Alert, Button, Flex, Typography } from "antd";
import type { PublicApiOutputs } from "@pbx/contracts/api";
import { api, orpc } from "../api.ts";
import { loadStripe, type CardElement, type Stripe } from "../billing.ts";
import { completeSetup } from "../billing-flow.ts";
import { ErrorNotice, Page } from "../components.tsx";

export const Route = createFileRoute("/_authenticated/billing")({ component: Billing });

function Billing() {
  const { actor } = Route.useRouteContext();
  const account = useQuery(orpc.account.queryOptions({ input: {}, staleTime: 0 }));
  const [editing, setEditing] = useState(false);
  const { refetch } = account;
  const reconciled = useCallback(() => {
    void refetch();
  }, [refetch]);
  return (
    <Page>
      <Typography.Title level={2}>Billing</Typography.Title>
      <Typography.Paragraph>
        $9.99 every 7 days, including 2 extensions and 500 shared US minutes.
      </Typography.Paragraph>
      <Typography.Paragraph>
        The first payment is charged now, prorated to the period end in your business timezone.
      </Typography.Paragraph>
      <ErrorNotice error={account.error} />
      {account.isPending && (
        <Typography.Paragraph role="status">Loading billing status...</Typography.Paragraph>
      )}
      {account.data && (
        <>
          <Typography.Paragraph role="status">
            Billing status: {account.data.status.replace("_", " ")}
          </Typography.Paragraph>
          <Typography.Paragraph>Business timezone: {account.data.timezone}</Typography.Paragraph>
          {account.data.status === "pending" && (
            <Alert
              type="info"
              showIcon
              title="Add a payment card and pay the first invoice to start using PBX."
            />
          )}
          {account.data.status === "past_due" && (
            <Alert
              type="warning"
              showIcon
              title="Payment is past due. Saving a card alone does not settle overdue invoices."
            />
          )}
          {actor.role === "admin" ? (
            account.data.status === "pending" || editing ? (
              <CardSetup replace={editing} onReconciled={reconciled} />
            ) : (
              <Button onClick={() => setEditing(true)}>Update payment card</Button>
            )
          ) : (
            <Typography.Paragraph>
              {account.data.status === "pending"
                ? "Ask your administrator to finish payment setup."
                : "Only a business administrator can manage the payment card."}
            </Typography.Paragraph>
          )}
        </>
      )}
      <Button loading={account.isFetching} onClick={() => void account.refetch()}>
        Refresh billing status
      </Button>
    </Page>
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
        <Typography.Title level={3}>Payment card</Typography.Title>
        <Typography.Paragraph id="card-help">
          Card details go directly to the payment gateway.
        </Typography.Paragraph>
        <div
          role="group"
          aria-label="Secure card details"
          aria-describedby="card-help"
          ref={target}
        />
        <ErrorNotice error={error} />
        <Typography.Paragraph role="status">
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
                    : "Enter your card to finish billing setup."}
        </Typography.Paragraph>
        <Typography.Paragraph>
          By saving your card, you authorize the prorated first payment and future plan payments.
        </Typography.Paragraph>
        <Flex wrap gap="small">
          <Button
            type="primary"
            htmlType="submit"
            loading={busy}
            disabled={busy || !ready || !cardComplete || verified || newCard}
          >
            Save payment card
          </Button>
          <Button disabled={busy || !ready} onClick={() => void submit(false)}>
            Check payment status
          </Button>
          <Button disabled={busy} onClick={() => restart(false)}>
            Retry existing setup
          </Button>
          <Button disabled={busy} onClick={() => restart(true)}>
            Use a different card
          </Button>
        </Flex>
      </Flex>
    </form>
  );
}

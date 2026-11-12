# Signup payment and paid access

How a new business saves a card, pays its first prorated invoice, and gains access to the
application. Code: `src/onboarding.ts` (state machine and recovery), `src/gateway.ts` (gateway
adapter), `packages/runtime/src/auth.ts` (`requirePaid`, `paidActor`), and the web routes
`apps/web/src/client/routes/_authenticated.tsx` and `_authenticated.billing.tsx`.

## Requirements this design serves

From `doc/requirements/PROJECT.md`:

- Signup collects business name, fixed timezone, admin email and password, and a card (section 2).
- Cards are saved with a SetupIntent through Stripe.js loaded from the course gateway; card numbers
  never reach our servers (section 1).
- The plan bought at signup is charged immediately, prorated linearly to the period end. A period
  is seven days from local midnight on the signup weekday (section 5).
- The API reports whether an account is active or past due, and every operation returning a
  SetupIntent `client_secret` says so in its description (section 6).

Our own policy on top of the spec:

- A business with no confirmed first payment (`pending`) can only log in, read its billing status,
  and pay. Every other authenticated operation returns HTTP 402. Members of such a business see a
  message asking their administrator to finish payment.
- A `past_due` business keeps application access; the spec restricts only its outgoing calls.
- Overcharging is disputed (excess plus a $15 fee, per the instructor), so every rounding favors
  the customer.

## Ownership

- Identity owns businesses, users, and sessions, and stays login-capable throughout onboarding. It
  stores no payment state.
- Billing owns gateway customers, SetupIntents, saved cards, invoices, and account status. Only
  Billing decides whether a business has paid.
- Other services ask Billing through the internal `status` RPC (`billingRpc` in
  `packages/contracts/src/api.ts`) via `requirePaid`. Routes that use `paidActor` are guarded;
  `/auth/*` and `/billing/*` are not.

## Flow

```mermaid
sequenceDiagram
    autonumber
    participant B as Browser
    participant I as Identity
    participant Bi as Billing
    participant G as Gateway (Stripe clone)

    B->>I: POST /auth/signup
    I-->>B: 201 session cookie
    Note over B: Web app sees status pending and shows only the Billing page

    B->>Bi: POST /billing/setup-intents
    opt no billing account yet
        Bi->>I: RPC business(id) for the timezone
        Bi->>Bi: insert account pending
    end
    opt no gateway customer yet
        Bi->>G: create Customer (idempotency key per business)
    end
    Bi->>G: create SetupIntent (usage off_session)
    Bi-->>B: clientSecret, publishableKey

    B->>G: Stripe.js confirmCardSetup (gateway iframe, 3DS if needed)
    B->>Bi: POST /billing/setup-intents/{id}/complete
    Bi->>G: GET SetupIntent and PaymentMethod, verify ownership
    Bi->>Bi: tx freeze signup invoice (prorated plan, frozen card)
    Bi->>G: create PaymentIntent unconfirmed, persist its ID
    Bi->>G: confirm off-session, then GET
    alt succeeded
        Bi->>Bi: tx invoice paid, account active, paid_through = period end
        Bi-->>B: active
    else authentication_required
        Bi-->>B: pending, nextAction authenticate
        B->>G: confirmCardPayment(secret, payment method)
        B->>Bi: POST complete again
    else card_declined
        Bi->>G: cancel, then GET confirms canceled
        Bi->>Bi: void invoice, clear setup
        Bi-->>B: pending, nextAction new_card
    end
    Note over B: Status active unlocks the menu, softphone, and guarded APIs
```

```mermaid
stateDiagram-v2
    state Account {
        [*] --> pending: first Billing request
        pending --> active: signup invoice paid (same tx)
        pending --> past_due: recovered payment whose period ended over 24h ago
        active --> past_due: 24h after paid_through
        past_due --> active: overdue invoices paid
    }
    state Invoice {
        [*] --> open: frozen before any charge request
        open --> paid: gateway reports succeeded
        open --> void: PaymentIntent confirmed canceled
    }
```

A missing account reads as `pending` without inserting a row, so `GET /billing/account` stays
read-only.

## Decisions

| Decision                   | Chosen                                                                                                                                       | Rejected because                                                                                                | Revisit when                                                                             |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| Business data for Billing  | Identity internal RPC `business({ id })`, called only when the account row is missing                                                        | A `business.created` event needs a broker connection in Identity, whose outage would take down signup and login | Something needs business data without a user request                                     |
| Where access is enforced   | Each service calls Billing's `status` RPC per guarded request                                                                                | A web-only redirect leaves the API open; an entitlement projection needs events no consumer handles yet         | Per-request latency or Billing availability matters; then project status to each service |
| Period anchor              | The signup invoice's pricing instant; `paid_through` is the frozen period end                                                                | Identity signup time gives a tiny or sub-$0.50 first charge when the card is added days later                   | The grader expects the Identity signup time                                              |
| Signup charge              | One line: base plan prorated over real elapsed time, rounded down                                                                            | Full price mid-period overcharges                                                                               | Never                                                                                    |
| Decline handling           | Cancel the PaymentIntent, confirm canceled by GET, void the invoice, re-price on the next verified card                                      | Reusing or updating an intent after an uncertain outcome can charge stale time or charge twice                  | Cancel becomes unsupported: keep the invoice open and pending                            |
| Concurrency                | No lock across gateway calls; short transactions with compare-and-set on invoice status and the expected `setup_intent_id`; idempotency keys | A row lock across gateway calls exhausts the 5-connection pool when the gateway is slow                         | Never without solving pool exhaustion                                                    |
| PaymentIntent creation     | Two steps: create unconfirmed with frozen amount and card, persist its ID, then confirm off-session                                          | Replaying `create(confirm=true)` after a lost response can charge an invoice that has since expired             | Never                                                                                    |
| Signup charge session type | Off-session                                                                                                                                  | On-session forces a second 3DS challenge right after setup                                                      | Never                                                                                    |
| Who drives completion      | `complete` as the fast path, plus a background resumer running the same function                                                             | Browser-only completion strands closed tabs and outages                                                         | Webhooks are tested; keep the resumer regardless                                         |
| Card setup tracking        | Only the current `setup_intent_id` on the account; a non-current ID returns status only                                                      | A setup-sessions table                                                                                          | Multiple saved cards or card history in the UI                                           |
| Gateway call journal       | The invoice row: amount, period, card, customer, and originating setup frozen before any payment call                                        | A separate operations table                                                                                     | More money-moving calls that can lose responses, such as refunds                         |
| Gateway client             | Official `stripe` SDK pointed at the clone, 4 s timeout, no automatic network retries                                                        | A handwritten client; hidden retries are unsafe while idempotency retention is unknown                          | Retention is established                                                                 |
| Charges under $0.50        | Not reachable at signup: the first charge is always 851 to 999 cents                                                                         | -                                                                                                               | Mid-period purchases exist                                                               |

## Completion rules

`complete` decides by stored state, not by how often it is called. The path ID is scoped to the
authenticated business; the browser never supplies customer, card, amount, or status.

1. A non-current setup ID cannot change state or receive another setup's secret.
2. Every PaymentIntent read is checked against the invoice: ID, customer, amount, currency, card,
   and `metadata.invoice_id`. A mismatch is a retryable error, never a settlement.
3. `succeeded` always settles first, even for an old invoice or after a failed confirm or cancel.
   Settlement never extends `paid_through` past the invoice period, so a payment recovered long
   after its period ended yields `past_due`, not `active`.
4. Before creating a PaymentIntent, the invoice records `payment_create_started_at`. If a create
   was claimed but its ID was never stored, recovery looks the intent up by customer and invoice
   metadata and never issues a second create. An inconclusive lookup returns 503 and may need
   operations review.
5. An invoice is stale after 10 minutes or once its period ends. A newer verified SetupIntent also
   replaces it. A stale or replaced invoice is voided only after the gateway confirms the intent
   canceled.
6. Once a signup invoice is paid, a verified replacement card only updates the saved card. It never
   charges signup again or resets `paid_through`.

| Gateway PaymentIntent status                         | Behavior                                                                  |
| ---------------------------------------------------- | ------------------------------------------------------------------------- |
| `succeeded`                                          | Settle; return status derived from `paid_through` and the 24 h grace rule |
| `requires_confirmation`                              | Confirm off-session while fresh, then GET                                 |
| `requires_action`                                    | Return `authenticate` with the invoice's secret and card                  |
| `requires_payment_method`, `authentication_required` | Same as `requires_action`                                                 |
| `requires_payment_method`, `card_declined`           | Cancel, GET canceled, void, return `new_card`                             |
| `requires_payment_method`, no classified error       | Leave open and pending; no new charge                                     |
| `processing`                                         | Leave open and pending                                                    |
| `canceled`                                           | Void, then re-price only if a current verified card exists                |
| Anything else                                        | Retryable error; no activation, capture, or replacement charge            |

Timeouts, network failures, 429, and 5xx are not declines: the request returns 503 and the
resumer reconciles later.

## Background resumer

Every 15 seconds, Billing claims up to 25 accounts whose `next_check_at` is due (`FOR UPDATE SKIP
LOCKED`, so replicas do not collide) and runs at most two at a time through the same `complete`
logic. Ticks do not overlap within a process. Due work is rescheduled 15 seconds out before any
I/O, or 60 seconds after a failure. There is no age cutoff: setups and payments recover after
arbitrarily long outages.

A paid account with no pending work is scheduled at `paid_through + 24 h`, when the resumer marks
it `past_due` without contacting the gateway. `GET /billing/account` derives `past_due` from the
same rule even before the resumer persists it.

## Course gateway behavior

Observed against the course Stripe clone on 2026-11-11 with fresh test customers. The clone is not
real Stripe; re-check these if behavior changes.

- Customer and PaymentIntent idempotency replays return the same object and HTTP outcome, including
  cached 402s. Same key with different parameters returns 400 `idempotency_error`. Concurrent
  same-key requests all return 200 with one object. Retention beyond immediate replay is unknown.
- Off-session charges after an `off_session` SetupIntent succeed without another challenge for
  4242424242424242 and 4000002500003155.
- 4000002760003184 returns 402 `authentication_required`; the browser completes it with
  `confirmCardPayment(secret, { payment_method })`. 4000000000000341 saves, then declines with
  `card_declined`. 4000000000009995 fails at `confirmCardSetup`.
- On decline or authentication failure the clone clears `payment_method` on the PaymentIntent;
  `last_payment_error.payment_method.id` still carries the card.
- Cancel works from `requires_payment_method` and fails after `succeeded`. Confirming a canceled
  intent fails without a charge.
- A customer-bound SetupIntent attaches its card to that customer automatically.
- Stripe.js, its card iframe, its API calls, and 3DS all use the gateway origin, so the CSP allows
  only that origin.
- Failed attempts also create Charge records; count successful charges, not intents.

## Invariants

Each is covered by `test/onboarding.integration.test.ts`, `test/integration.test.ts`, or
`packages/runtime/test/auth.test.ts`.

1. Card data only enters the gateway iframe.
2. Billing trusts gateway GETs, never browser-reported results.
3. Invoice amount, period, and card are frozen before any charge request.
4. At most one unfinished PaymentIntent per signup invoice, and at most one non-void signup invoice
   per account.
5. An account becomes active only in the transaction that marks its signup invoice paid.
6. `paid_through` comes from the invoice period, never from payment time.
7. Only the current `setup_intent_id` can change the account's card.
8. Pending businesses get no application capability beyond authentication and billing.

## Open questions

- Does the course tool call `complete` after `confirmCardSetup`, and which instant does the grader
  treat as signup for proration?
- How long does the clone retain idempotency keys? Until known, uncertain creates are reconciled by
  lookup only.
- Desk phones register through Telephony's FreeSWITCH directory, which has no payment check. Only
  extensions created before the paid-access check could be affected.

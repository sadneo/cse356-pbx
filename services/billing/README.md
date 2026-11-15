# Billing

Owns prices, usage rating, billing periods, accounts, signup payments, and invoices. Served at
`/api/v1/billing`.

## Status

| Feature                                           | State                      |
| ------------------------------------------------- | -------------------------- |
| Public price list (`GET /billing/catalog`)        | Implemented                |
| Operator pricing console (`/operator/pricing`)    | Implemented                |
| Intake of billable call legs (`billing.legs`)     | Implemented                |
| Call rating, billing periods, proration           | Implemented                |
| Accounts (`GET /billing/account`)                 | Read-only financial status |
| Card setup, signup invoices and payment recovery  | Implemented                |
| Paid-access check for pending businesses (402)    | Implemented                |
| Purchases, recurring collection, included minutes | Implemented                |
| Calling restrictions for past-due accounts        | Implemented                |

Identity remains login-capable throughout onboarding. Billing provisions a pending account when
an administrator starts card setup, using Identity's internal business-timezone lookup. A missing
account reads as pending without insertion. Only gateway-verified settlement activates Billing.
Other services call Billing's internal `status` RPC and return 402 to pending businesses.

The full design, including decisions, completion rules, and observed gateway behavior, is in
[ONBOARDING.md](ONBOARDING.md).

## Onboarding and recovery

- `POST /billing/setup-intents` creates or resumes a gateway customer and SetupIntent. Explicit
  replacement preserves the saved card until verification. Mutations require an administrator.
- `POST /billing/setup-intents/{id}/complete` verifies ownership, freezes a prorated base-plan
  invoice, and reconciles its PaymentIntent. It returns financial status and optional browser
  authentication or replacement-card work. Stale setup IDs disclose status only.
- `src/onboarding.ts` owns settlement and background reconciliation. Gateway I/O stays outside
  database transactions. Creation claims and gateway lookup recover lost responses without
  blindly issuing another payment. An inconclusive lookup returns 503 and can require operations
  review if a claimed create never reached the gateway.
- Paid-through plus 24 elapsed hours determines grace expiry. Saving a replacement card preserves
  that deadline and never charges signup again.

An account remains pending until its first payment is verified. The first invoice fixes the signup
billing period; verified settlement activates the account and creates its base-plan subscription.
Recurring collection uses the subscription's price and allowance snapshots.

## Configuration

Billing requires `STRIPE_API_URL`, `STRIPE_PUBLIC_KEY`, and `STRIPE_SECRET_KEY` at startup. The
secret is supplied only to Billing. Kubernetes uses `pbx-billing-gateway`; public values come from
the platform role's `stripeApiUrl`, `stripeJsUrl`, and `stripePublicKey` options. Existing deployments
should add the gateway Secret without regenerating their database or internal credentials.

Compose needs the gateway variables in a protected environment or ignored `.env`. The database
bootstrap creates the Billing role for fresh volumes; existing volumes need the missing role and
schema provisioned deliberately, without deleting their data.

Until the first payment is confirmed, the web app shows only the Billing page, without the menu
or softphone. Administrators collect cards in the gateway's Card Element and complete any payment
authentication before server reconciliation; members can read status. The web service needs
`STRIPE_JS_URL` and `STRIPE_API_URL` for the public script configuration and CSP origins. Its
`/config.json` response exposes only the script URL and uses `no-store`. Gateway permissions are
combined with Ant Design's per-response style nonce; `unsafe-eval` remains disabled.

## Data

Schema `billing`, role `pbx_billing`.

- `accounts`: business ID, explicit `pending`/`active`/`past_due` status, copied timezone,
  gateway references, creation claims, paid-through and reconciliation timestamps, and revision.
- `invoices`/`invoice_lines`: frozen periods, whole-cent totals and exact line amounts. Partial
  uniqueness permits one non-void signup invoice and one non-void renewal per business/period.
  The writer owns `total_cents = floor(sum(amount_cents))` within the invoice transaction.
- `subscription_items` and `subscription_periods`: product prices, allowances, renewal preferences, and invoiced coverage.
- `payment_attempts` and `compensations`: durable subsequent collection attempts and failed-number purchase credits/refunds.
- `usage_legs`, `usage_periods`, and `usage_charges`: all completed legs, shared included seconds, and immutable rated charges.
- `billing_cycles`: closed periods and durable collection schedules.

## Money

- All API monetary amounts use USD. Invoice responses omit a currency field; the API description
  defines the currency and the units of fields ending in `Cents`.
- Amounts are decimal strings, stored as SQL `numeric`, and computed with big.js in strict mode
  (`src/decimal.ts`). Oxlint forbids `Number`, `parseFloat`, `parseInt`, and implicit number
  coercion under `services/billing`.
- Rounding always favors the customer. Overcharging costs us the excess plus a $15 dispute fee.
- Per-leg charges are not rounded; only invoice totals are.

Why big.js over decimal.js (same author):

- Strict mode throws on JavaScript number inputs: "an error will be thrown if a primitive number is
  passed to the Big constructor" ([big.js docs](https://mikemcl.github.io/big.js/#strict)).
  decimal.js has no equivalent option.
- big.js sets division precision in decimal places
  ([DP](https://mikemcl.github.io/big.js/#dp)), which matches how money is rounded. decimal.js uses
  significant digits ([precision](https://mikemcl.github.io/decimal.js/#precision)).
- decimal.js adds trigonometric, exponential, and logarithmic functions that billing does not need.

## Prices

Prices live in `billing.price_lists`, one row per saved version; the highest version is live and
every billing replica reads it per request. Rows are never updated, so the table is the price
history. Migration `0013_operator_prices` seeds version 1 from `initialPrices` in
`src/catalog.ts`. Prices are per seven-day period unless noted.

Recurring items are paid in advance. Call usage is postpaid and billed after each period.

The public `/pricing` page and the authenticated Billing page share the price list from the catalog
API. Login and signup link to `/pricing`, so customers can compare rates before creating an account.

Initial prices:

| Item                            | Price                              | Course ceiling                     |
| ------------------------------- | ---------------------------------- | ---------------------------------- |
| Plan (5 extensions, 250 US min) | $8.99                              | $11.50 per included extension      |
| Extra extension                 | $1.99                              | $11.50                             |
| Local number                    | $2.37                              | $3.25                              |
| Toll-free number                | $3.40                              | $3.50                              |
| International calling add-on    | $2.50                              | $4.60                              |
| Call recording add-on           | $1.99                              | $4.60                              |
| US minutes beyond included      | $0.02/min                          | $0.06/min                          |
| Incoming toll-free              | $0.052/min                         | $0.06/min                          |
| International                   | 3x vendor rate, at least $0.05/min | 6x vendor rate, at least $0.06/min |

Ceilings are from `doc/requirements/PROJECT.md` section 2; customers do not buy above them.
`ceilings` in `src/catalog.ts` holds them, and saving a price list above any ceiling fails with 400. A multiplier and minimum within their ceilings keep every per-prefix price within its
ceiling.

Which price applies:

- Purchases use the live list, read inside the purchase transaction.
- A signup invoice records its `price_list_version`; the plan subscription created when it is paid
  uses that version, so a price change mid-signup cannot change what the customer bought.
- Calls are rated with the list that was live when the call was answered (`answered_at`, else
  `ended_at`).
- Existing subscription items keep the unit price they were bought at.

### Operator pricing console

The operator account edits prices at `/operator/pricing`. The page compares our live prices with
other groups' public prices and shows our cost: the lowest price per item that does not lose money
(`ourCosts` in `src/catalog.ts`). Prices below cost save after a confirmation; only the course
ceilings block a save.

Endpoints are under `/api/v1/operator/billing` (Ingress routes them to Billing ahead of Identity's
`/api/v1/operator`) and are left out of `/openapi.json`:

| Endpoint                            | Purpose                                                         |
| ----------------------------------- | --------------------------------------------------------------- |
| `GET /operator/billing/prices`      | Live version, prices, and our costs                             |
| `PUT /operator/billing/prices`      | Save `{ expectedVersion, prices }`; 409 if the version is stale |
| `GET /operator/billing/competitors` | Fetch every other group's prices now                            |

Every request checks the operator session (cookie or Bearer token) with Identity's internal
`operatorIntrospect`; customer sessions get 401. Other groups' endpoints and response formats are
hard-coded in `src/competitors.ts`: fetches never follow redirects, time out after 5 seconds, read
at most 1 MB, and are validated before use. A group that fails shows as unavailable without failing
the others. Results are never cached.

### Costs

US/Canada local numbers cost $1.50 per 7 days; UK local
numbers cost $2 plus $1 setup. US toll-free costs $3 plus $2 setup; UK toll-free costs $2.50
plus $5 setup. Local and toll-free prices cover the highest recurring provider fee plus a
standalone card charge (2.9% + $0.30); setup and prorated purchases can still lose money.
US minutes cost up to
$0.015/min (Alaska; most US routes are $0.006/min), incoming toll-free $0.025/min in the US and $0.05/min in the UK, and each card
charge 2.9% + $0.30. `ourCosts` uses the most expensive route and provider fee for each item.

## Rating

`rateLeg` in `src/rating.ts` computes a leg's charge; `src/usage.ts` applies it to stored legs:

- Customer time is billed in 30/6 increments on answered time; vendor cost is per answered second.
- The longest prefix across both course rate decks (`src/rates/*.json`) picks the vendor and rate.
- US minutes use the plan's shared included minutes first, then the per-minute price.
  International and incoming toll-free time is always per minute.
- The plan includes 250 US minutes per account per seven-day period. An unpaid renewal retains
  that period's allowance, so rating deducts included seconds immediately and charges only excess
  usage. Late payment settles the plan invoice without resetting the allowance or rewriting charges.
  Historical calls retain their allowance after the subscription ends. Overdue calling restrictions
  and stopping the next unpaid renewal are enforced separately from usage rating.
- Legs without a vendor, without a route, or whose vendor disagrees with the route are returned as
  `unrateable` rather than guessed.

Routing rules from the instructor on Piazza:

- The US vendor serves only the 50 states and DC. Puerto Rico, USVI, Guam, and other non-US +1
  codes are international: no included minutes, and they need the international add-on.
- Destinations missing from the international deck have no route (the vendor returns 404) and are
  blocked.

## Periods and proration

`src/period.ts`:

- A period is seven days from local midnight on the signup weekday, in the account's timezone,
  computed with temporal-polyfill (Node 24 has no built-in Temporal). Weeks that cross a DST change
  are 167 or 169 hours long.
- Proration is linear over real elapsed time, rounded down to whole cents.
- The course payment gateway rejects charges below $0.50 with `amount_too_small` (verified
  2026-11-10). `chargeableNow` tells callers to add smaller amounts to the next renewal invoice; the
  customer must be told when this happens.

## Subscriptions

`POST /billing/subscriptions` purchases the base plan, extension capacity, or an international
calling/recording add-on. A registered card is required. Other products require a current accepted
base plan with renewal enabled. Prices come from the catalog. Quantity applies to additional
extensions; other products have one unit. Reuse `requestId` and the original input to retry.
`GET /billing/subscriptions` lists the business's items. Public operations require an administrator.
An account is validated as settled when read for purchasing or collection, giving those operations
required payment references and a signup anchor. Additional purchases require accepted current
base-plan coverage: a scheduled cancellation, unpaid renewal, or expired plan requires resolution first.

Purchase time is recorded by the server. Proration uses the current seven-day account-local period
and real elapsed time across DST changes, multiplying unit price by quantity before rounding.
The subscription and initial invoice are finalized in the same transaction. Failed payments leave
coverage pending; paying the invoice activates coverage without a separate status update. Small
balances explicitly deferred by Billing grant credit through period end and remain distinguishable
from paid invoices. Accepted plan coverage includes deferred balances and balances carried to another
invoice; unpaid overdue renewal invoices still determine past-due status.
Expired purchase quotes cannot start a new charge; existing payment results
can still be reconciled.

`PATCH /billing/subscriptions/{id}` changes `renew`. Stopping renewal preserves coverage through
period end and does not refund the period. Stopping the plan pauses its items' renewals without
changing their individual `renew` settings. Resuming the plan before period end restores renewal for
items whose own `renew` setting is enabled. Individually stopped items remain stopped.
Current coverage expires unless renewed by the scheduled billing
feature. Prices and included plan allowances are snapshotted on each purchased item.
Current subscriptions can stop renewal while their invoice is unpaid; the existing debt remains
payable. Resuming renewal requires current accepted coverage.

Renewal requires the ending subscription period's invoice to be paid, deferred, or carried forward.
An unpaid period expires at its boundary; its items stop renewing, and Provisioning releases its
numbers through the lifecycle worker. Existing invoices remain payable. Paying after expiry settles
the debt without restoring retired subscriptions or released numbers; a new plan purchase is required.
Collection-blocked invoices awaiting compensation do not prevent purchasing a replacement plan.

Trusted services call `billingClient().entitlements({ businessId })` with the internal token to read
current purchased access. `extensionLimit` is the covered plan's included extensions plus covered
additional extension quantities. `internationalCalling` and `callRecording` report covered add-ons.
New purchases require a paid, deferred, or carried-forward invoice and a covered base plan.
Renewed items retain access while their renewal invoice is open; overdue outgoing-call restrictions
are enforced through account status. Renewing accepted items also retain access during the period-close
scan delay, bounded by the account's 24-hour grace interval. Scheduled cancellation preserves access
until period end. Unpaid items stop renewing at the next boundary. Missing coverage returns zero
capacity and disabled add-ons.

PBX must enforce `extensionLimit` when creating or enabling extensions, including concurrent requests.
Telephony must check `internationalCalling` for every external leg outside the US and `callRecording`
before recording. These checks are consumer integration work; the RPC does not enforce them by itself.
Account status and overdue calling restrictions remain separate. The RPC computes access at request
time; consumers must refresh it as coverage changes rather than retaining a snapshot indefinitely.

Numbers use `billingRpc.purchaseSubscription` with a provider-owned resource reference; public
subscription purchases exclude numbers. Provisioning owns number activation and release, while
Billing owns the financial subscription. Number renewal changes use
`billingRpc.updateSubscriptionRenewal`. Provisioning performs provider ordering, trunk assignment,
and recovery; it requests failed-purchase compensation from Billing. Billing schedules recurring charges;
provider number renewal is coordinated by Provisioning.
Provisioning confirms `number_fulfilled_at` after validating the DID and trunk. Number purchases
that have not been fulfilled are excluded from recurring renewal charges.

## Invoices and collection

Trusted services finalize invoices through `billingRpc.createInvoice` and collect them through
`billingRpc.collectInvoice`, authenticated with the internal token. Public clients can list and
read their business's invoices and request collection through `POST /billing/invoices/{id}/pay`.
All public invoice operations require an administrator. Clients cannot supply charge amounts.
Invoice list and detail responses include `periodStart` and `periodEnd`, the inclusive start and
exclusive end of the stored billing period. Renewal invoices cover the new recurring period and
also itemize usage from ended periods.

Public invoice payments and subscription purchases return an optional `nextAction` when the card
needs authentication. It contains the PaymentIntent client secret, frozen payment method, and public
gateway key. Confirm with Stripe.js, then pay the same invoice again. Invoice reads, internal RPCs,
and background recovery omit this action. The website keeps these secrets out of query caches.
Pending number orders expose their invoice and a payment action on the order page.

Invoice request IDs identify immutable input: identical retries reuse the invoice; changed input
returns conflict. Exact cents are summed before the invoice total is rounded down once. Positive
balances below the gateway minimum remain deferred. The next renewal invoice incorporates those exact
balances and links the original invoices to it; original invoices are no longer independently
payable. Zero-total invoices are paid without a gateway request.

`src/cycles.ts` closes elapsed account-local periods and invoices the new period's renewing items
plus available uninvoiced usage ending before the boundary. Call lines identify the session, leg,
destination, billed seconds, and included seconds. Late accounting goes onto a later invoice.
Pending accounting gets a settlement window within the one-hour invoicing deadline; accounting
requiring review stays unbilled. Subscription period history preserves earlier coverage and invoices.

The account cursor, coverage changes, invoice, and usage references commit together under an account
lock. Period uniqueness prevents duplicate closes. Scheduled collection claims a retry time before
calling the gateway and resumes after restarts using existing PaymentIntent reconciliation. Timing
is defined in `src/cycles.ts`. Provider renewal is owned by Provisioning.

Scheduled recovery also reconciles processing payment attempts for public subscription purchases,
and attempts awaiting card authentication for one hour after creation or the latest Pay request.
Declined purchase attempts require an explicit retry. Number purchase recovery belongs to Provisioning.

Collection reserves an attempt with a fixed amount, customer, and card under an invoice row lock.
An unconfirmed PaymentIntent is created and its ID persisted before confirmation. Confirmation
holds the invoice lock so compensation can safely block collection and cancel or refund the intent.
Retries retrieve that intent first, including after a process restart. Concurrent requests share
the pending attempt. A new attempt is created only after a definitive failure. Amount, currency,
and customer must match before the invoice is marked paid. Processing or additional-authentication
results remain unresolved rather than starting another charge. Provider errors leave the attempt
available for reconciliation. Unknown payment results are reconciled promptly, and so are
authentication results for one hour after creation or the latest Pay request; a Pay request also
moves the renewal's next scheduled check to that moment. Declines and abandoned authentication
follow a backoff schedule measured from invoice creation. After two weeks automatic retries stop:
the invoice stays open and past due, and a card replacement or manual payment still collects it.
Collection claims expire quickly so a restart after a successful gateway charge can recover without
waiting for the next scheduled retry.

## Past-due policy and recovery

PBX serializes extension creation per business and checks Billing's `extensionLimit` before
inserting. Enabled and disabled extensions count toward the limit. Add-on policy events and the
entitlements RPC share the same coverage calculation, including deferred balances and renewal grace.

`src/policy.ts` derives a deadline from the oldest unpaid cycle invoice's period boundary plus
24 elapsed hours. Explicitly deferred balances and invoices blocked for compensation do not create
a past-due deadline. Clearing every overdue invoice restores active status. A status recorded without
a cycle deadline is preserved until an associated debt transition establishes the financial state.
The policy, account revision, and `billing.account.updated` outbox event commit together. The
periodic worker also initializes policy snapshots for existing accounts. Invoice creation, settlement,
and compensation mark the account's policy unpublished in the same transaction. The worker reads
those accounts and newly expired deadlines, so stable active and past-due accounts avoid repeated
locking. An interrupted publication remains discoverable after a restart.
Migration `0006_policy_recovery` marks existing accounts unpublished once so deployment recalculates
their financial policy from stored invoices and coverage history.

Telephony stores the latest snapshot per business and ignores older revisions. Its local policy
checks the deadline directly, so the 24-hour cutoff also applies before the next status event.
Internal and incoming legs remain permitted; every newly placed external leg requires authorization,
including forwarding, transfers, and simultaneous external ringing. Unknown billing state denies
external legs. Registration, directory lookup, and established calls are unaffected.

Trusted routing code calls `POST /internal/calls/authorize` on Telephony with `businessId` and
`external`, using the internal token. The response contains `allowed` and `reason`. The business
must come from authenticated routing context. The FreeSWITCH XML handler also returns a rejecting
dialplan for blocked authenticated business contexts, using the SIP authentication identity rather
than a phone-supplied business ID. Public/incoming contexts retain their existing lookup behavior.

Completing a replacement SetupIntent queues cycle retries in the same transaction as the card change.
Registering the card alone does not restore permission. Successful collection updates
the invoice; policy reconciliation and outbox delivery restore permission afterward. Pending gateway
results reuse their PaymentIntent, including after a restart. Telephony performs no per-leg Billing RPC.
If the old card's intent requires additional authentication, replacement first cancels that intent
and verifies cancellation before retrying with the saved card. Processing payments remain under
reconciliation so an uncertain charge cannot be duplicated on the replacement card.

The external PSTN routing/bridge path is a separate integration point in this repository. Every such
path must honor the authorization decision before creating an external leg. Tests cover the HTTP
policy and FreeSWITCH XML response; live SIP/PSTN call enforcement requires that routing integration.

`billingRpc.compensateNumberPurchase` retires a failed number subscription and blocks collection
of its invoice's remaining balance. A credit removes only that purchase's charge, following carried
balances to the collecting invoice. Paid charges receive a partial refund; unpaid charges receive
a credit. Original invoice items and totals stay fixed. `creditedAmountCents` reports the adjustment;
`payment_attempts.amount_cents` records each collection's actual amount.

Compensation holds the account and invoice locks while settling the gateway result. Pending
payments and refunds keep collection blocked for a later recovery pass. Refunds use a purchase-specific
idempotency key and are looked up by payment intent and purchase metadata after an uncertain response.
Unresolved operations beyond the safe idempotency window or failed refunds require review. A
cancellation without a subscription creates a tombstone that prevents a late purchase from charging.
`billingRpc.resumeSubscription` reconciles existing collection without retrying a declined card.

## Payment gateway rules

From the instructor's Piazza post on the payment gateway:

- "Charging a customer more than it owes is disputed: the excess and a $15 dispute fee come back
  out of your bank."

Verified against the course gateway: refunds do not return gateway fees, and there is no separate
authorize/capture step.

`src/gateway.ts` uses the Stripe SDK with a four-second timeout. Signup gateway operations share two concurrent slots.
Payment creation is unconfirmed; confirmation follows persistence of its identifier. Uncertain
creates are recovered through paginated metadata lookup. Only explicit idempotency-in-use
conflicts retry automatically; ambiguous outcomes require reconciliation. Gateway responses
are validated before use, and errors exclude credentials and response internals.
Collection and refund responses use Zod schemas at the gateway boundary. Expandable Stripe
references become IDs there; invoice and compensation logic still verifies ownership and amounts.

## Scheduled recovery

Billing started with `--worker` schedules policy, cycle, usage, and onboarding recovery; without it,
the process serves the API and consumes events but runs no scans. Kubernetes runs one
`billing-worker` Deployment with that flag, replaced with `Recreate`, alongside the scalable
`billing` API Deployment. Compose runs a single billing process with the flag.

Each tick reserves a PostgreSQL connection and takes a session advisory lock through `src/scans.ts`.
A second session skips a tick while another owns that scan, and overlapping ticks within one process
also skip. Different scans can run concurrently. The worker's connection pool leaves capacity for
domain transactions while all four scans hold their coordination connections. Session locks do not
survive transaction-mode connection pooling, so the worker needs a direct database connection.

Completion or failure releases the lock; ending the database session also releases it. A lost lock
session can overlap with work already in progress, so row locks, durable claims, unique constraints,
and gateway idempotency remain necessary.

The `billing.legs` consumer rates each new leg right after its intake transaction commits, before
acknowledging the message. That rating gives up after a two-second wait for the account lock. Any
error is logged and the leg stays pending for the usage scan, so a failing leg never blocks the
queue or restarts the consumer. Legs waiting on a period close or plan payment are also retried by
the scan.

## Tests

- Unit: `test/rating.test.ts`, `test/period.test.ts`, `test/catalog.test.ts` (ceilings and our
  costs), `test/competitors.test.ts` (each group's response format and fetch limits).
- Integration: `test/integration.test.ts` covers leg intake (each external leg stored once despite
  duplicate CDRs) and the price list served from the built bundle.
- `test/schema.integration.test.ts` checks fresh, populated-upgrade and repeated migrations,
  same-batch pending status, foreign keys, uniqueness, and amount constraints. The account-status
  migration takes an accounts-table lock; schedule upgrades accordingly.
- `test/onboarding.integration.test.ts` uses real PostgreSQL with a gateway fixture for concurrent
  completion, lost responses, stale setup, ownership, settlement, replacement, grace expiry, price
  list versioning, and signup settlement after a price change.
- `test/scans.integration.test.ts` checks replica exclusion, failure recovery, independent scans,
  and lock release after session termination against PostgreSQL.
- `apps/web/test/billing.test.ts` checks browser reconciliation and gateway CSP configuration.
  Ordinary integration tests use local fixtures and never contact the course gateway.

Real gateway browser tests require all four `STRIPE_*` variables and explicit opt-in:

```sh
BILLING_GATEWAY_E2E=1 pnpm exec vitest run --project integration test/integration.test.ts -t 'gateway iframe signup'
```

These tests create remote customers and payments. They cover normal payment, authentication,
decline/replacement, reload reuse, one successful signup charge, card-data isolation and CSP.
Keep credentials in protected environment variables and enable this suite deliberately.

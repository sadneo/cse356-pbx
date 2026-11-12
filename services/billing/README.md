# Billing

Owns prices, usage rating, billing periods, accounts, payments, and invoices. Served at
`/api/v1/billing`.

## Status

| Feature                                         | State                            |
| ----------------------------------------------- | -------------------------------- |
| Public price list (`GET /billing/catalog`)      | Implemented                      |
| Intake and rating of call legs (`billing.legs`) | Implemented                      |
| Billing periods and proration                   | Implemented as pure functions    |
| Accounts (`GET /billing/account`)               | Provisioned from business signup |
| Card setup, retrieval, replacement              | Implemented                      |
| Invoice finalization, reads, manual collection  | Implemented                      |
| Subscription purchases and renewal settings     | Implemented                      |
| Failed number purchase credits and refunds      | Implemented                      |
| Shared included-minute accounting, usage API    | Implemented                      |
| Scheduled renewal and cycle payment retries     | Implemented                      |
| Past-due policy and card replacement recovery   | Implemented                      |

Identity publishes `business.created` in the signup transaction. Billing consumes it to create an
account asynchronously. Account reads return 404 until the event is applied. Identity's outbox
migration also publishes existing businesses. Replayed events preserve existing account state.

## Data

Schema `billing`, role `pbx_billing`.

- `accounts`: business ID, `active`/`past_due` status, copied timezone and signup time, revision.
  Signup time is nullable for legacy rows until their business event is applied. Account creation
  does not indicate that a card or subscription has been paid. Gateway customer and default
  payment-method IDs link the account to its saved card.
- `card_setups`: client request ID, business, gateway SetupIntent ID, and completion time.
  Retried completed setups preserve the current default card.
- `subscription_items`: product, resource, quantity, catalog-price and plan-allowance snapshots,
  initial invoice, coverage period, and renewal preference. Coverage state is derived from the
  invoice and period rather than stored as a second payment status.
- `invoices` / `invoice_items`: immutable exact charges, rounded payable totals, and collection state.
- `payment_attempts`: ordered attempts with fixed customer/card references and a gateway PaymentIntent ID.
- `compensations`: durable number-purchase cancellations, credited cents, and gateway refund references.
- `usage_legs`: completed legs from `call.leg.ended` (queue `billing.legs`), including free calls.
  The original payload supports rating and history projection after restarts. Unique on
  `(source, source_leg_id)`, so redelivered accounting is stored once. Rating state distinguishes
  pending work from accounting that needs review; legacy rows without a payload need review.
- `usage_periods`: account-period allowance snapshots and shared US seconds consumed.
- `usage_charges`: immutable per-leg charges, included and charged seconds, effective customer
  and vendor rates, and an invoice reference assigned when invoiced.

## Money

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

`pricing` in `src/catalog.ts`, per seven-day period unless noted:

| Item                            | Price                              | Course ceiling                     |
| ------------------------------- | ---------------------------------- | ---------------------------------- |
| Plan (2 extensions, 500 US min) | $9.99                              | $11.50 per included extension      |
| Extra extension                 | $4.99                              | $11.50                             |
| Local number                    | $2.29                              | $3.25                              |
| Toll-free number                | $3.29                              | $3.50                              |
| International calling add-on    | $1.99                              | $4.60                              |
| Call recording add-on           | $1.99                              | $4.60                              |
| US minutes beyond included      | $0.02/min                          | $0.06/min                          |
| Incoming toll-free              | $0.04/min                          | $0.06/min                          |
| International                   | 3x vendor rate, at least $0.03/min | 6x vendor rate, at least $0.06/min |

Ceilings are from `doc/requirements/PROJECT.md` section 2; customers do not buy above them.
`ceilings` in `src/catalog.ts` holds them, and `test/catalog.test.ts` checks every price and every
rate deck row against them, so a price change above a ceiling fails CI.

Prices sit below the ceilings while covering each item's cost: local numbers cost us $1.50 and
toll-free numbers $3.00 (+$2.00 setup) per 7 days at the DID provider, US minutes $0.006/min,
incoming toll-free $0.025/min, and each card charge 2.9% + $0.30.

## Rating

`src/usage.ts` rates durable accounting through `rateLeg` in `src/rating.ts`:

- Customer time is billed in 30/6 increments on answered time; vendor cost is per answered second.
- The longest prefix across both course rate decks (`src/rates/*.json`) picks the vendor and rate.
- US minutes use the plan's shared included minutes first, then the per-minute price.
  International and incoming toll-free time is always per minute.
- Legs without a vendor, without a route, or whose vendor disagrees with the route are returned as
  `unrateable` rather than guessed.

Each leg belongs to the account-local period containing its end time. Its entire answered duration
is rated in that period, including calls spanning a boundary. The accepted plan's included-minute
snapshot supplies one shared allowance for all extensions; included minutes are granted in full
for an accepted plan in the period. Account and period locks serialize consumption across workers.
The charge, consumed seconds, rating state, and `call.leg.rated` outbox event commit together.
Completed ratings remain fixed when duplicate accounting arrives. Late accounting uses its end-time
period and that period's remaining allowance.

Pending account provisioning leaves rating pending; US calls also wait for unresolved plan payments.
Calls without accepted plan
coverage use no included seconds. Incoming DID type comes from the business's accepted number
subscription. Unknown DIDs and unrateable answered calls require review. Unanswered and internal
calls are free. A periodic worker resumes pending accounting after restarts.

`GET /billing/usage` reports the current period's allowance, usage charge, and unresolved leg counts.
`GET /billing/usage/legs` lists rated legs with pagination, exact charges, and included seconds used.
Both require a business administrator. Usage collection through an invoice is handled by scheduled
billing separately.

Calls Media consumes `call.leg.rated` to fill exact call-history amounts. The event includes the
original leg so history can be created when rating arrives first; later accounting preserves its
amounts. Inbox deduplication and the producer leg identity make replay safe.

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
  2026-11-10). `chargeableNow` tells callers to add smaller amounts to the next invoice; the
  customer must be told when this happens.

## Gateway configuration

The payment gateway uses the official Stripe SDK through `src/gateway.ts`. Set `STRIPE_URL`
to the course gateway HTTPS origin and `STRIPE_SECRET_KEY` to its secret key. Compose passes the
key only to Billing; Kubernetes uses the `pbx-stripe` Secret. The SDK initializes when the
factory is called, so account and catalog routes can run without payment credentials.

Customer creation uses a stable business-specific idempotency key. Callers must persist the
returned customer ID before reusing it; provider idempotency retention is finite. SDK requests
have a ten-second timeout per attempt and one network retry. Provider errors become sanitized
502 responses. Card setup uses the APIs below. Charging is implemented separately.

For local test fixtures, HTTP is allowed only for the loopback addresses `127.0.0.1` and `[::1]`.
All other gateway origins require HTTPS.

## Card APIs

All card operations require a business administrator.

- `POST /billing/card/setup` with a client-generated UUID `requestId` returns a SetupIntent ID
  and its `clientSecret`. Retry with the same request ID. Confirm the setup with the course
  Stripe.js in the browser; card numbers and CVC must go directly to the gateway.
- `POST /billing/card` with `setupIntentId` verifies successful setup, the account's customer,
  and the payment method's customer before saving or replacing the default card. Saving a card
  durably schedules immediate collection of outstanding cycle invoices. The response confirms card
  registration; invoice payment and restoration of outbound permission follow asynchronously.
- `GET /billing/card` returns the default card's brand, last four digits, expiry, and payment
  method ID, or `card: null`. Display details are read from the gateway rather than duplicated
  in the database.

## Subscriptions

`POST /billing/subscriptions` purchases the base plan, extension capacity, or an international
calling/recording add-on. A registered card is required. Other products require a current accepted
base plan with renewal enabled. Prices come from the catalog. Quantity applies to additional
extensions; other products have one unit. Reuse `requestId` and the original input to retry.
`GET /billing/subscriptions` lists the business's items. Public operations require an administrator.

Purchase time is recorded by the server. Proration uses the current seven-day account-local period
and real elapsed time across DST changes, multiplying unit price by quantity before rounding.
The subscription and initial invoice are finalized in the same transaction. Failed payments leave
coverage pending; paying the invoice activates coverage without a separate status update. Small
balances explicitly deferred by Billing grant credit through period end and remain distinguishable
from paid invoices. Expired purchase quotes cannot start a new charge; existing payment results
can still be reconciled.

`PATCH /billing/subscriptions/{id}` changes `renew`. Stopping renewal preserves coverage through
period end and does not refund the period. Stopping the plan stops all item renewals. Resuming the
plan resumes only that item. Current coverage expires unless renewed by the scheduled billing
feature. Prices and included plan allowances are snapshotted on each purchased item.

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

Invoice request IDs identify immutable input: identical retries reuse the invoice; changed input
returns conflict. Exact cents are summed before the invoice total is rounded down once. Positive
balances below the gateway minimum remain deferred. The next invoice incorporates those exact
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

Collection reserves an attempt with a fixed amount, customer, and card under an invoice row lock.
An unconfirmed PaymentIntent is created and its ID persisted before confirmation. Confirmation
holds the invoice lock so compensation can safely block collection and cancel or refund the intent.
Retries retrieve that intent first, including after a process restart. Concurrent requests share
the pending attempt. A new attempt is created only after a definitive failure. Amount, currency,
and customer must match before the invoice is marked paid. Processing or additional-authentication
results remain unresolved rather than starting another charge. Provider errors leave the attempt
available for reconciliation. Unknown payment results are reconciled promptly; definitive declines
use the regular retry delay. Collection claims expire quickly so a restart after a successful
gateway charge can recover without waiting for the full decline retry delay.

## Past-due policy and recovery

`src/policy.ts` derives a deadline from the oldest unpaid cycle invoice's period boundary plus
24 elapsed hours. Explicitly deferred balances and invoices blocked for compensation do not create
a past-due deadline. Clearing every overdue invoice restores active status. A status recorded without
a cycle deadline is preserved until an associated debt transition establishes the financial state.
The policy, account revision, and `billing.account.updated` outbox event commit together. The
periodic worker also initializes policy snapshots for existing accounts.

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

Saving a new card queues cycle retries in the same transaction as the card change and starts a
targeted collector. Saving the card alone does not restore permission. Successful collection updates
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

## Tests

- Unit: `test/rating.test.ts`, `test/period.test.ts`, `test/catalog.test.ts` (including the
  ceiling check over real prices).
- Integration: `test/integration.test.ts` covers leg intake (each external leg stored once despite
  duplicate CDRs) and the price list served from the built bundle.

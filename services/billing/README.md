# Billing

Owns prices, usage rating, billing periods, accounts, signup payments, and invoices, served at
`/api/v1/billing`.

## Onboarding

`POST /billing/setup-intents` and `POST /billing/setup-intents/{id}/complete` save a card and
collect the prorated first invoice. Account activation requires a verified card and settlement;
a zero-dollar invoice settles without creating a gateway charge. Until
then, other services return 402 through Billing's internal `status` RPC.
[ONBOARDING.md](ONBOARDING.md) has the flow, decisions, completion rules, and observed gateway
behavior.

## Configuration

Billing requires `STRIPE_API_URL`, `STRIPE_PUBLIC_KEY`, and `STRIPE_SECRET_KEY` at startup. The
secret is supplied only to Billing. Kubernetes uses `pbx-billing-gateway`; public values come from
the platform role's `stripeApiUrl`, `stripeJsUrl`, and `stripePublicKey` options.

`PBX_URL` supplies PBX's internal service URL. Billing checks its authenticated `departureStatus`
RPC before renewing subscriptions. A failed lookup leaves the period open for a later scan. The same
RPC returns the business's extension count, which sizes prepaid top-ups.

Until the first payment is confirmed, the web app shows only the Billing page, without the menu or
softphone. Administrators enter cards in the gateway's Card Element and complete any authentication
before the server reconciles; members can only read status. The web service needs `STRIPE_JS_URL`
and `STRIPE_API_URL` for the script configuration and CSP origins. Its `/config.json` exposes only
the script URL, with `no-store`. The CSP allows the gateway alongside Ant Design's per-response
style nonce; `unsafe-eval` stays disabled.

## Data

Schema `billing`, role `pbx_billing`.

- `accounts`: business ID, explicit `pending`/`active`/`past_due` status, copied timezone,
  gateway references, creation claims, paid-through and reconciliation timestamps, revision, and
  prepaid credit balance.
- `invoices`/`invoice_lines`: frozen periods, whole-cent totals and exact line amounts. Partial
  uniqueness permits one non-void signup invoice and one non-void renewal per business/period.
  The writer owns `total_cents = floor(sum(amount_cents))` within the invoice transaction.
  `credit_cents` is the prepaid credit the invoice buys; `usage_deducted_cents` is the prepaid usage
  it lists at zero charge.
- `subscription_items` and `subscription_periods`: product prices, allowances, renewal preferences, and invoiced coverage.
- `payment_attempts`: durable collection attempts, each with its fixed amount, customer, and card.
- `usage_legs` and `usage_periods`: completed legs billing may charge, with each rated leg's
  immutable charge and whether it was prepaid, and shared included seconds. Billing receives only
  legs that pass `mayCharge` (`packages/contracts`) and deletes a leg once it rates it free, so
  invoices and usage reports list only usage, including calls covered by included minutes.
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
history. The baseline migration seeds version 1 from `initialPrices` in `src/catalog.ts`. Prices
are per seven-day period unless noted, and the course ceilings (`doc/requirements/PROJECT.md`
section 2) are `ceilings` beside them. Saving a price list above any ceiling fails with 400. US and
international minutes cost a multiplier times the route's vendor rate; international minutes also
have a minimum per minute. The US multiplier is capped so the most expensive US route stays within
$0.06/min, and an international multiplier and minimum within their ceilings keep every
international price within its ceiling.
Recurring items are paid in advance; call usage is invoiced after each period unless the price list
is prepaid (see [Prepaid usage](#prepaid-usage)). The public `/pricing`
page and the Billing page show the same catalog API.

Which price applies:

- Purchases use the live list, read inside the purchase transaction.
- A signup invoice records its `price_list_version`; the plan subscription created when it is paid
  uses that version, so a price change mid-signup cannot change what the customer bought.
- Calls are rated with the list that was live when the call was answered (`answered_at`, else
  `ended_at`).
- Existing subscription items keep their saved renewal unit price.

A price list can carry a scheduled flash sale (`flashSale`: `enabled`, a `multiplier`, and weekly
`windows` in New York time; see `src/flash-sale.ts`). Inside a window every price except the prepaid
top-up is multiplied, so `"0"` makes them free and `"0.5"` halves them. Windows give weekdays
(Monday=1 through Sunday=7) and `HH:mm` start and end times; 24:00 is allowed as an end, so
overnight sales are split at midnight. The sale is saved with the rest of the price list, so each
version keeps the schedule that applied when a call started.

Purchases made during a sale pay the sale price through their first billing period and save the
regular price for renewal; a zero invoice completes without creating a PaymentIntent. Calls
starting inside a window use included US minutes first and are rated at sale prices after that.
Calls without a start time fall back to answer or end time.

The public catalog shows effective prices plus the sale state, next boundary, and regular renewal
prices. The operator Pricing page shows the schedule editor and effective and regular prices.

It also forecasts scheduled gross billing per day for 7, 14, or 28 days starting today, grouped by
New York date. The forecast uses saved subscription prices and the period-close renewal rules, skips
canceled products and unfulfilled numbers, and adds known unbilled usage and eligible deferred
balances when due (balances below the gateway minimum carry forward). It assumes future renewals are
paid and shows open invoice balances separately. It leaves out future calls, new purchases,
retries, provider costs, and failed payments, so it estimates neither profit nor collections. Each
forecast reads one database snapshot and writes nothing.

### Operator pricing console

The operator account edits prices at `/operator/pricing`. The page compares our live prices with
other groups' public prices and shows our cost: the lowest price per item that does not lose money
(`ourCosts` in `src/catalog.ts`). Prices below cost save after a confirmation; only the course
ceilings block a save.

Endpoints are under `/api/v1/operator/billing` (Ingress routes them to Billing ahead of Identity's
`/api/v1/operator`) and are left out of `/openapi.json`:

| Endpoint                            | Purpose                                                         |
| ----------------------------------- | --------------------------------------------------------------- |
| `GET /operator/billing/prices`      | Regular and effective prices, sale state, and provider costs    |
| `PUT /operator/billing/prices`      | Save prices, including the flash sale; reject stale versions    |
| `GET /operator/billing/competitors` | Fetch every other group's prices now                            |
| `GET /operator/billing/forecast`    | Daily scheduled billing; `days` defaults to 14 and accepts 1-28 |

Every request checks the operator session (cookie or Bearer token) with Identity's internal
`operatorIntrospect`; customer sessions get 401. Other groups' endpoints and response formats are
hard-coded in `src/competitors.ts`: fetches never follow redirects, time out after 5 seconds, read
at most 1 MB, and are validated before use. A group that fails shows as unavailable without failing
the others. Results are never cached.

### Costs

US/Canada local numbers cost $1.50 per 7 days; UK local numbers cost $2 plus $1 setup. US toll-free
costs $3 plus $2 setup; UK toll-free costs $2.50 plus $5 setup. Local and toll-free prices cover the
highest recurring provider fee plus a standalone card charge (2.9% + $0.30); setup and prorated
purchases can still lose money. US minutes cost up to $0.015/min (Alaska; most US routes are
$0.006/min), incoming toll-free $0.025/min in the US and $0.05/min in the UK, and each card charge
2.9% + $0.30. `ourCosts` uses the most expensive route and provider fee for each item.

## Rating

`rateLeg` in `src/rating.ts` computes a leg's charge; `src/usage.ts` applies it to stored legs:

- Customer time is billed in 30/6 increments on answered time; vendor cost is per answered second.
- The longest prefix across both course rate decks (`packages/contracts/src/rates/`) picks the vendor
  and rate. Telephony routes outbound calls with the same decks.
- US minutes use the plan's shared included minutes first, then cost `usMultiplier` x the route's
  vendor rate. International minutes always cost `intlMultiplier` x the vendor rate, at least
  `intlMinimumPerMinute`; incoming toll-free time is always a flat per-minute price.
- The plan includes 250 US minutes per account per seven-day period. An unpaid renewal keeps that
  period's allowance: rating deducts included seconds right away and charges only the excess, and
  late payment neither resets the allowance nor rewrites charges. Calls keep their allowance after
  the subscription ends. Overdue restrictions and renewal stops are handled outside rating.
- Legs without a vendor, without a route, or whose vendor disagrees with the route are returned as
  `unrateable`.

Routing rules from the instructor on Piazza:

- The US vendor serves only the 50 states and DC. Puerto Rico, USVI, Guam, and other non-US +1
  codes are international: no included minutes, and they need the international add-on.
- Destinations missing from the international deck have no route (the vendor returns 404) and are
  blocked.

## Prepaid usage

A price list with `prepaid` set sells usage in advance (PROJECT.md section 5): `topUpPer10Extensions`
and `topUpBelow`, the balance that triggers a top-up. Without it, usage is invoiced after each
period. Calls follow the list live when they were answered, so legs rated before the switch stay
invoiced. Saving a list without `prepaid` after a prepaid one fails with 400: credit already sold has
no invoiced equivalent. The top-up must be within the $25 ceiling, at least the $0.50 gateway
minimum, and above `topUpBelow`.

- An account's top-up is `topUpPer10Extensions` times its extensions / 10, rounded up and at least
  once, with fractional cents rounded down (`topUpCents` in `src/credit.ts`). Extensions are PBX's
  current count, disabled ones included.
- The signup invoice adds one top-up to the prorated plan; no extensions exist before signup is
  paid.
- Rating subtracts each prepaid leg's charge from `accounts.credit_cents` under the account lock.
  The balance may go negative: calls are never refused for lack of credit while the card works.
- Paying an invoice adds its `credit_cents` to the balance in the same transaction.
- The cycles scan issues a `top_up` invoice for each active account with a current plan, no open
  top-up, and a balance below `topUpBelow`. Departed businesses get none. The account lock keeps at
  most one top-up open. Top-ups get a `billing_cycles` row whose `period_start` is the issue time,
  so they are collected, retried, and made past due 24 hours after issue like renewals.
- Period close lists prepaid legs at zero with the amount deducted, and records the sum as the
  invoice's `usage_deducted_cents`.

A business that departs or loses its plan with a negative balance gets no further top-up, and that
balance is not collected.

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

`POST /billing/subscriptions` buys the base plan, extension capacity, or the international calling
or call recording add-on. It needs an administrator and a registered card. Every product other than
the base plan also needs a current, accepted base plan with renewal on; a scheduled cancellation,
unpaid renewal, or expired plan must be resolved first. Prices come from the catalog, quantity
applies only to additional extensions, and a retry reuses `requestId` with the original input.
`GET /billing/subscriptions` lists the business's items. Purchases and collection read the account
as settled, which gives them its payment references and signup anchor.

The server records the purchase time. Proration covers the rest of the current account-local period
in real elapsed time, multiplying unit price by quantity before rounding. The subscription and its
first invoice commit in one transaction. A failed payment leaves coverage pending, and paying the
invoice activates it. A small balance Billing defers grants coverage through period end and stays
distinct from a paid invoice. Accepted plan coverage includes deferred balances and balances
carried to another invoice; past-due status comes from unpaid overdue renewal invoices. An expired
purchase quote cannot start a new charge, but its existing payment results can still be reconciled.

`PATCH /billing/subscriptions/{id}` sets `renew`. Stopping renewal keeps coverage through period end
with no refund. Stopping the plan pauses renewal of all its items without changing their own
`renew`; resuming the plan before period end restores renewal for items whose `renew` is on. Each
item snapshots its price and included allowance, and coverage that is not renewed expires. An item
with an unpaid invoice can still stop renewing, and the debt stays payable. Resuming renewal needs
current accepted coverage.

Deleting a business's last extension cancels renewal of all its subscriptions: plan, add-ons,
extension capacity, and phone numbers. PBX publishes `business.departed` through its outbox; Billing
consumes it on `billing.departures`, checks that the business still has no extensions, and cancels.
Paid coverage runs to period end. Creating extensions again changes no renewal settings; the
customer resumes explicitly. Period close also catches businesses with no extensions and an
extension deletion in PBX's outbox. Businesses that never created an extension keep their renewal
settings, and disabled extensions count as extensions.

Renewal needs the ending period's invoice paid, deferred, or carried forward. Otherwise the period
expires at its boundary, its items stop renewing, and Provisioning's lifecycle worker releases its
numbers. The invoices stay payable, but paying after expiry restores neither subscriptions nor
numbers; the customer buys a new plan.

Trusted services read current access with `billingClient().entitlements({ businessId })` and the
internal token. `extensionLimit` is the covered plan's included extensions plus covered additional
extensions; `internationalCalling` and `callRecording` report covered add-ons. Without coverage it
returns zero capacity and disabled add-ons. Renewed items keep access while their renewal invoice
is open, and during the period-close scan delay up to the account's 24-hour grace interval; overdue
accounts lose outgoing calls through account status instead. A scheduled cancellation keeps access
until period end. PBX checks `extensionLimit` when creating extensions, and Telephony gets the
add-on flags in Billing's account snapshot and checks them per call. The result is computed per
request, so consumers must not keep it.

Provisioning buys numbers through `billingRpc.purchaseSubscription` with a provider resource
reference (public purchases exclude numbers) and changes their renewal with
`billingRpc.updateSubscriptionRenewal`. Provisioning owns ordering, activation, release, and
provider renewal; Billing owns the subscription and its recurring charges. Before ordering,
Provisioning calls `billingRpc.checkPurchase`, which applies the purchase rules and records nothing.
The purchase happens only after the DID is routed, so proration starts when the customer has the
number, and Provisioning then sets `number_fulfilled_at`. Unfulfilled number purchases do not
renew. A declined charge leaves the number active with an open invoice; if it stays unpaid, the item
does not renew and the number is released at period end.

The card charge and the provider order cannot be made atomic: the course gateway has no separate
authorize/capture step, and provider orders complete asynchronously or are canceled. Ordering first
means a failure costs us the provider fee for a declined card instead of charging a customer for a
number they never receive, which would need a refund and risk a dispute.

## Invoices and collection

Trusted services create invoices with `billingRpc.createInvoice` and collect them with
`billingRpc.collectInvoice`, using the internal token. Administrators can list and read their
business's invoices and pay one with `POST /billing/invoices/{id}/pay`; clients never supply
amounts. Invoices include the stored period's `periodStart` (inclusive) and `periodEnd`
(exclusive). A renewal invoice covers the new recurring period and itemizes usage from ended
periods.

When the card needs authentication, invoice payments and subscription purchases return `nextAction`
with the PaymentIntent client secret, the frozen payment method, and the public gateway key. The
client confirms with Stripe.js and pays the same invoice again. Reads, internal RPCs, and background
recovery never return it, and the website keeps these secrets out of query caches. Pending number
orders show their invoice and a payment action on the order page.

An invoice request ID identifies its input: an identical retry returns the same invoice, and changed
input is a conflict. Totals sum exact cents and round down once. A positive balance below the
gateway minimum is deferred; the next renewal invoice absorbs it and links the original, which can
no longer be paid on its own. Zero-total invoices are marked paid without a gateway request.

`src/cycles.ts` closes elapsed account-local periods. Each close invoices the new period's renewing
items plus uninvoiced usage that ended before the boundary; call lines give the session, leg,
destination, billed seconds, and included seconds. Pending accounting gets a settlement window that
still meets the one-hour invoicing deadline. Later accounting goes on a later invoice, and
accounting that needs review stays unbilled. Subscription period history keeps earlier coverage
and invoices. A departed business still gets a period-close invoice for its usage and deferred
balances, with no recurring charges. Collection is scheduled at period close, after the settlement
window, so the first attempt comes within a day of the period ending. Declines, authentication,
gateway outages, and the $0.50 minimum can delay payment.

The account cursor, coverage changes, and the invoice with its final total commit together under the
account lock. Call lines are then written in chunks, each in its own transaction without the account
lock, so closing an account with hundreds of thousands of calls holds the lock for seconds. Until
the last chunk commits, the invoice is `itemizing`: lists, reads, payment, and scheduled collection
skip it, and rating holds back late legs from the closed period so the lines and total stay fixed.
A restart resumes after the last committed chunk, and period uniqueness prevents duplicate closes.
Scheduled collection claims a retry time before calling the gateway and resumes after a restart
through PaymentIntent reconciliation. Timing constants are in `src/cycles.ts`; Provisioning owns
provider renewal.

Scheduled recovery also reconciles processing purchase attempts, including numbers, and attempts
awaiting card authentication for one hour after creation or the latest Pay request. A declined
purchase needs an explicit retry.

Collection works like this:

- Under an invoice row lock, it reserves an attempt with a fixed amount, customer, and card.
- It creates an unconfirmed PaymentIntent and saves the ID before confirming, so no database lock is
  held during the gateway call. Retries retrieve that intent first, even after a restart, and
  concurrent requests share the pending attempt. A new attempt starts only after a definitive
  failure.
- The invoice is marked paid only when amount, currency, and customer match.
- Processing and authentication-required results stay unresolved instead of starting another
  charge, and provider errors leave the attempt for reconciliation. Unknown results are reconciled
  promptly; authentication results are reconciled for one hour after creation or the latest Pay
  request, which also moves the renewal's next check to that moment.
- Declines and abandoned authentication retry on a backoff measured from invoice creation. After two
  weeks automatic retries stop; the invoice stays open and past due until a new card or a manual
  payment collects it.
- Collection claims expire quickly, so a restart after a successful charge recovers without waiting
  for the next scheduled retry.

## Past-due policy and recovery

PBX serializes extension creation per business and checks `extensionLimit` before inserting;
enabled and disabled extensions both count. Add-on policy events and the entitlements RPC share one
coverage calculation, including deferred balances and renewal grace.

`src/policy.ts` sets the past-due deadline 24 hours after the oldest unpaid cycle invoice's period
boundary (for a prepaid top-up, its issue time). Deferred balances set no deadline, and clearing
every overdue invoice restores active status. A status recorded without a cycle deadline is kept
until a debt transition sets the financial state. The policy, account revision, and
`billing.account.updated` outbox event commit together. Invoice creation and settlement mark the
account's policy unpublished in the same transaction. The worker reads those accounts and newly
expired deadlines, and initializes snapshots for existing accounts, so stable accounts are not
locked repeatedly and an interrupted publication is found after a restart.

Telephony keeps the latest snapshot per business, ignores older revisions, and checks the deadline
itself, so the 24-hour cutoff applies before the next status event arrives. Internal and incoming
legs are always allowed. Every new external leg, including forwards, transfers, and simultaneous
external ringing, needs authorization, and an unknown billing state denies it. Registration,
directory lookup, and established calls are unaffected.

Routing code calls Telephony's `POST /internal/calls/authorize` with `businessId`, `external`, and
the internal token; the response has `allowed` and `reason`. The business must come from the
authenticated routing context. The FreeSWITCH XML handler also returns a rejecting dialplan for
blocked businesses, identified by SIP authentication rather than a business ID sent by the phone.
Public and incoming contexts keep their usual lookup.

Completing a replacement SetupIntent queues cycle retries in the same transaction as the card
change; registering a card alone restores nothing. A successful collection updates the invoice, and
policy reconciliation and outbox delivery then restore permission. Telephony makes no per-leg
Billing RPC. Pending gateway results reuse their PaymentIntent, even after a restart. If the old
card's intent needs authentication, replacement cancels it and verifies the cancellation before
retrying with the new card. Processing payments stay under reconciliation so an uncertain charge is
never duplicated on the new card.

Kamailio asks Telephony before every PSTN leg, and Telephony applies the same policy (see the
[telephony design](../../doc/telephony/DESIGN.md)).

## Payment gateway rules

From the instructor's Piazza post on the payment gateway:

- "Charging a customer more than it owes is disputed: the excess and a $15 dispute fee come back
  out of your bank."

Verified against the course gateway: refunds do not return gateway fees, and there is no separate
authorize/capture step.

`src/gateway.ts` uses the Stripe SDK with a four-second timeout; signup operations share two
concurrent slots. PaymentIntents are created unconfirmed and confirmed after their ID is saved.
Uncertain creates are recovered by a paginated metadata lookup. Only explicit idempotency-in-use
conflicts retry automatically; other ambiguous outcomes go to reconciliation. Responses are
validated with Zod at the gateway boundary, where expandable Stripe references become IDs; invoice
logic still checks ownership and amounts. Errors leave out credentials and response internals.

## Scheduled recovery

Billing started with `--worker` schedules policy, cycle (including prepaid top-ups), usage, and
onboarding recovery; without it, the process serves the API and consumes events but runs no scans. Kubernetes runs one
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

Billing's database connections set a two-second `lock_timeout` (`src/main.ts`), so a request never
holds a pool connection while it waits on rows another transaction holds. An API request whose lock
wait times out answers 503. Migrations wait for locks as long as they need.

The `billing.legs` consumer rates each new leg right after its intake transaction commits and the
message is acknowledged. When an account's lock wait times out, the consumer and the usage scan push
that account's pending legs back a few seconds and move on to other accounts. Other errors are logged
and the leg stays pending for the usage scan, so a failing leg never blocks the queue or restarts the
consumer. Legs waiting on a plan payment or an itemizing renewal are also retried by the scan.

## Tests

Ordinary tests use local gateway fixtures and never contact the course gateway. Real gateway browser
tests create remote customers and payments, so they need all four `STRIPE_*` variables and explicit
opt-in:

```sh
BILLING_GATEWAY_E2E=1 pnpm exec vitest run --project integration test/integration.test.ts -t 'gateway iframe signup'
```

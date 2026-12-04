# Billing

Owns prices, usage rating, billing periods, accounts, signup payments, and invoices. Served at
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

Until the first payment is confirmed, the web app shows only the Billing page, without the menu
or softphone. Administrators collect cards in the gateway's Card Element and complete any payment
authentication before server reconciliation; members can read status. The web service needs
`STRIPE_JS_URL` and `STRIPE_API_URL` for the public script configuration and CSP origins. Its
`/config.json` response exposes only the script URL and uses `no-store`. Gateway permissions are
combined with Ant Design's per-response style nonce; `unsafe-eval` remains disabled.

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

Scheduled flash sales are controlled by `flashSaleEnabled` on the existing operator price update
endpoint. The toggle defaults to off. Regular prices remain stored in each version; effective prices
are calculated from `src/flash-sale.ts` in New York time, including daylight saving time. Operators
edit weekly windows using `flashSaleWindows` on the same endpoint. Each window has weekdays
(Monday=1 through Sunday=7), `start`, and `end` in HH:mm format; 24:00 is allowed as an end.
Split overnight windows at midnight. Overlapping windows form one continuous sale. Existing price
versions retain their previous windows, so late call records use the schedule that applied when
the call started. No boundary job or temporary price overwrite is needed.

Sale purchases cost zero through their first billing period and save the regular price for renewal.
Signup still verifies a card through its SetupIntent; a zero invoice completes without creating a
PaymentIntent. Calls starting inside a sale window cost zero and retain provider costs. US calls
consume included minutes first; excess minutes are free during the sale. Older call records
without a start time fall back to answer time or end time.
Other calls retain the regular price list effective at answer time.

The public catalog exposes the active promotion, next boundary, and regular renewal prices. The
operator Pricing page shows the schedule editor, effective and regular prices, and a daily billing
forecast for 7, 14, or 28 days including today, grouped in New York time. Forecasts use saved
subscription prices and the same renewal eligibility as period closing. Canceled products and
unfulfilled numbers are excluded. Known unbilled usage and eligible deferred balances are added
when due; balances below the gateway minimum carry forward. Future renewals are assumed paid.
Open invoice balances appear separately. Future calls, new purchases, retries, provider costs,
and payment success probabilities are excluded, so this is scheduled gross billing, not profit
or guaranteed collections. Forecast reads use one consistent database snapshot and write nothing.

### Operator pricing console

The operator account edits prices at `/operator/pricing`. The page compares our live prices with
other groups' public prices and shows our cost: the lowest price per item that does not lose money
(`ourCosts` in `src/catalog.ts`). Prices below cost save after a confirmation; only the course
ceilings block a save.

Endpoints are under `/api/v1/operator/billing` (Ingress routes them to Billing ahead of Identity's
`/api/v1/operator`) and are left out of `/openapi.json`:

| Endpoint                            | Purpose                                                            |
| ----------------------------------- | ------------------------------------------------------------------ |
| `GET /operator/billing/prices`      | Regular and effective prices, sale state, and provider costs       |
| `PUT /operator/billing/prices`      | Save prices and optional `flashSaleEnabled`; reject stale versions |
| `GET /operator/billing/competitors` | Fetch every other group's prices now                               |
| `GET /operator/billing/forecast`    | Daily scheduled billing; `days` defaults to 14 and accepts 1-28    |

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
- The longest prefix across both course rate decks (`packages/contracts/src/rates/`) picks the vendor
  and rate. Telephony routes outbound calls with the same decks.
- US minutes use the plan's shared included minutes first, then cost `usMultiplier` x the route's
  vendor rate. International minutes always cost `intlMultiplier` x the vendor rate, at least
  `intlMinimumPerMinute`; incoming toll-free time is always a flat per-minute price.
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

Deleting a business's last extension cancels renewal for every subscription, including its plan,
add-ons, extension capacity, and phone numbers. PBX publishes `business.departed` through its
transactional outbox; Billing consumes it on `billing.departures` and confirms that the business
still has no extensions before cancelling. Paid coverage continues through period end. Creating
extensions again leaves renewal settings unchanged; resuming subscriptions requires an explicit action.

The period-close check also recognizes businesses with no extensions and an extension-deletion
history in PBX's outbox. Businesses that have never created extensions retain their renewal settings.
Disabled extensions count as remaining extensions.

Renewal requires the ending subscription period's invoice to be paid, deferred, or carried forward.
An unpaid period expires at its boundary; its items stop renewing, and Provisioning releases its
numbers through the lifecycle worker. Existing invoices remain payable. Paying after expiry settles
the debt without restoring retired subscriptions or released numbers; a new plan purchase is required.

Trusted services call `billingClient().entitlements({ businessId })` with the internal token to read
current purchased access. `extensionLimit` is the covered plan's included extensions plus covered
additional extension quantities. `internationalCalling` and `callRecording` report covered add-ons.
New purchases require a paid, deferred, or carried-forward invoice and a covered base plan.
Renewed items retain access while their renewal invoice is open; overdue outgoing-call restrictions
are enforced through account status. Renewing accepted items also retain access during the period-close
scan delay, bounded by the account's 24-hour grace interval. Scheduled cancellation preserves access
until period end. Unpaid items stop renewing at the next boundary. Missing coverage returns zero
capacity and disabled add-ons.

PBX checks `extensionLimit` when creating extensions. Telephony receives the add-on flags in
Billing's account snapshot and checks them per call. The RPC computes access at request time;
consumers must not keep its result.

Numbers use `billingRpc.purchaseSubscription` with a provider-owned resource reference; public
subscription purchases exclude numbers. Provisioning owns number ordering, activation, and release,
while Billing owns the financial subscription. Number renewal changes use
`billingRpc.updateSubscriptionRenewal`. Billing schedules recurring charges; provider number renewal
is coordinated by Provisioning.

Provisioning calls `billingRpc.checkPurchase` before placing a provider order. It runs the same
eligibility rules as a purchase and records nothing. The purchase itself happens only after the DID
is routed, so proration starts when the customer has the number, and Provisioning then confirms
`number_fulfilled_at`. A declined charge leaves the number active with an open invoice; if it stays
unpaid, the item does not renew and the number is released at period end. Number purchases that
have not been fulfilled are excluded from recurring renewal charges.

The card charge and the provider order cannot be made atomic: the course gateway has no separate
authorize/capture step, and provider orders complete asynchronously or are canceled. Ordering first
means a failure costs us the provider fee for a declined card instead of charging a customer for a
number they never receive, which would need a refund and risk a dispute.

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

Departed businesses still receive a period-close invoice for available uninvoiced usage and deferred
balances, with no new recurring charges. The worker schedules collection at period close, allowing
the accounting settlement window above, to attempt collection within one day of the period ending.
Card declines, required authentication, gateway outages, and balances below the $0.50 gateway
minimum can delay payment. Late accounting is included in a later invoice.

The account cursor, coverage changes, and invoice with its final total commit together under the
account lock. The call lines are written afterwards in chunks of legs, each chunk its own transaction
without the account lock, so closing an account with hundreds of thousands of calls holds the lock
for seconds. Until the last chunk commits, the invoice is `itemizing`: invoice lists, reads, payment,
and scheduled collection skip it, and rating holds back late legs from the closed period so the
listed calls and the total stay fixed. A restart resumes after the last committed chunk. Period
uniqueness prevents duplicate closes. Scheduled collection claims a retry time before
calling the gateway and resumes after restarts using existing PaymentIntent reconciliation. Timing
is defined in `src/cycles.ts`. Provider renewal is owned by Provisioning.

Scheduled recovery also reconciles processing payment attempts for subscription purchases,
including numbers, and attempts awaiting card authentication for one hour after creation or the
latest Pay request. Declined purchase attempts require an explicit retry.

Collection reserves an attempt with a fixed amount, customer, and card under an invoice row lock.
An unconfirmed PaymentIntent is created and its ID persisted before confirmation, which holds no
database lock during the gateway call. Retries retrieve that intent first, including after a process restart. Concurrent requests share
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

`src/policy.ts` derives a deadline from the oldest unpaid cycle invoice's period boundary (a prepaid
top-up's issue time) plus 24 elapsed hours. Explicitly deferred balances do not create a past-due deadline. Clearing every overdue invoice restores active status. A status recorded without
a cycle deadline is preserved until an associated debt transition establishes the financial state.
The policy, account revision, and `billing.account.updated` outbox event commit together. The
periodic worker also initializes policy snapshots for existing accounts. Invoice creation and
settlement mark the account's policy unpublished in the same transaction. The worker reads
those accounts and newly expired deadlines, so stable active and past-due accounts avoid repeated
locking. An interrupted publication remains discoverable after a restart.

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

Kamailio asks Telephony before every PSTN leg, and Telephony applies the same policy (see the
[telephony design](../../doc/telephony/DESIGN.md)).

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
Collection responses use Zod schemas at the gateway boundary. Expandable Stripe references become
IDs there; invoice logic still verifies ownership and amounts.

## Scheduled recovery

Billing started with `--worker` schedules policy, cycle (including prepaid top-ups), usage, and
onboarding recovery; without it,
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

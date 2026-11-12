# Billing

Owns prices, usage rating, billing periods, and (later) accounts, payments, and invoices. Served at
`/api/v1/billing`.

## Status

| Feature                                          | State                           |
| ------------------------------------------------ | ------------------------------- |
| Public price list (`GET /billing/catalog`)       | Implemented                     |
| Intake of billable call legs (`billing.legs`)    | Implemented                     |
| Call rating, billing periods, proration          | Implemented as pure functions   |
| Accounts (`GET /billing/account`)                | Route only; returns 404 for all |
| Cards, purchases, included minutes, invoices     | Not implemented                 |
| Payment retries, past-due blocking, entitlements | Not implemented                 |

Accounts are blocked on how Billing learns about a new business (business ID, timezone, signup
time): a `business.created` event from Identity, or an Identity internal RPC. This is still
undecided with the Identity owner.

## Data

Schema `billing`, role `pbx_billing`.

- `accounts`: business ID, explicit `pending`/`active`/`past_due` status, copied timezone,
  gateway references, creation claims, paid-through and reconciliation timestamps, and revision.
- `invoices`/`invoice_lines`: frozen periods, whole-cent totals and exact line amounts. Partial
  uniqueness permits one non-void signup invoice and one non-void renewal per business/period.
  The writer owns `total_cents = floor(sum(amount_cents))` within the invoice transaction.
- `usage_legs`: potentially billable legs from `call.leg.ended` (queue `billing.legs`): placed
  external legs and incoming legs to a DID. Internal legs are always free and are skipped. Unique
  on `(source, source_leg_id)`, so redelivered accounting is stored once.
  New events retain caller and start time; historical rows keep NULL for those fields.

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

`rateLeg` in `src/rating.ts` (not yet wired to `usage_legs`):

- Customer time is billed in 30/6 increments on answered time; vendor cost is per answered second.
- The longest prefix across both course rate decks (`src/rates/*.json`) picks the vendor and rate.
- US minutes use the plan's shared included minutes first, then the per-minute price.
  International and incoming toll-free time is always per minute.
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
  2026-11-10). `chargeableNow` tells callers to add smaller amounts to the next invoice; the
  customer must be told when this happens.

## Payment gateway rules

From the instructor's Piazza post on the payment gateway:

- "Charging a customer more than it owes is disputed: the excess and a $15 dispute fee come back
  out of your bank."

Verified against the course gateway: refunds do not return gateway fees, and there is no separate
authorize/capture step.

`src/gateway.ts` uses the Stripe SDK with a four-second timeout and two concurrent operations.
Payment creation is unconfirmed; confirmation follows persistence of its identifier. Uncertain
creates are recovered through paginated metadata lookup. Only explicit idempotency-in-use
conflicts retry automatically; ambiguous outcomes require reconciliation. Gateway responses
are validated before use, and errors exclude credentials and response internals.

## Tests

- Unit: `test/rating.test.ts`, `test/period.test.ts`, `test/catalog.test.ts` (including the
  ceiling check over real prices).
- Integration: `test/integration.test.ts` covers leg intake (each external leg stored once despite
  duplicate CDRs) and the price list served from the built bundle.
- `test/schema.integration.test.ts` checks fresh, populated-upgrade and repeated migrations,
  same-batch pending status, foreign keys, uniqueness, and amount constraints. The account-status
  migration takes an accounts-table lock; schedule upgrades accordingly.

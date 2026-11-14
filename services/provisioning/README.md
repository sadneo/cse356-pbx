# Provisioning

Owns the phone numbers (DIDs) a business buys from the course DID provider, a DIDWW API v3 clone.
Served at `/api/v1/numbers`.

## Status

| Feature                           | State           |
| --------------------------------- | --------------- |
| Search available numbers          | Implemented     |
| List the business's numbers       | Implemented     |
| Purchase and durable order status | Implemented     |
| Order recovery and compensation   | Implemented     |
| Release and scheduled release     | Implemented     |
| Assign an existing inbound trunk  | Implemented     |
| Events (e.g. `number.activated`)  | Not implemented |

## API

Search and number lists require a session. Purchases and order status require an administrator.

- `GET /numbers/available?country=US&kind=local&areaCode=631&city=york&limit=20`: numbers that can
  be bought now. `country` defaults to `US`, `kind` to `local` (`local` or `toll_free`), `limit` to
  20 (1-50). `areaCode` and `city` are optional; `city` matches part of the area name,
  case-insensitively. Numbers are not reserved; another buyer may take one first. Prices are in
  `GET /billing/catalog`. Each result includes `availableDidId` for purchase.
- `GET /numbers`: the business's numbers that are `active` or `release_scheduled`, oldest first.

- `POST /numbers` with `requestId` (UUID) and `availableDidId` buys the provider-verified
  number through Billing. Reuse both values to retry the same purchase. The response contains the
  durable order state, invoice reference, coverage end, and owned number after routing completes.
- `GET /numbers/orders/{id}` reads local order status without charging or contacting the provider.
- `DELETE /numbers/{id}` stops renewal in Billing and returns the number
  and `releaseAt`. Coverage continues until that time. Repeated requests preserve the schedule.
  Public subscription renewal changes for numbers remain owned by Provisioning.

Contracts live in `packages/contracts/src/api.ts` (`provisioningApi`).

## Internal number directory

`provisioningClient()` from `@pbx/runtime/auth` uses `PROVISIONING_URL` and the internal token.
The deployment ConfigMap provides the service URL. Both operations read only Provisioning's database.

- `ownedNumber({ businessId, numberId })` confirms that an unreleased number belongs to the
  authenticated business. Unknown, released, and other-business numbers return `NOT_FOUND`.
  PBX must derive `businessId` from its authenticated actor when configuring a destination.
- `lookupNumber({ number })` accepts a normalized E.164 number with `+` and returns its current
  owner. Unknown or released numbers return `null`. Release-scheduled numbers remain discoverable
  until `releaseAt`; once that deadline passes, lookup returns `null` even before the worker finishes.

Both return `{ numberId, businessId, number, status }` when a match exists. A resold number resolves
to its new owner. Telephony can use this mapping to resolve an incoming DID; PBX owns destination
configuration and Telephony owns applying that destination. These routing consumers remain separate
integration work. The directory does not decide overdue calling policy.

## Data

Schema `provisioning`, role `pbx_provisioning`.

`number_orders` persists the provider inventory ID, number, kind, SKU, trunk, Billing invoice,
provider order/DID IDs, coverage end, and progress. A live-number unique index prevents competing
local purchases from collecting for the same number. `closed_at` releases the claim after a
completed compensation; number release must also close the originating claim. Recovery uses
expiring database leases shared by HTTP requests and background workers.

`numbers`: one row per DID bought for a business, linked to its originating order when available.
Coverage, release time, recovery lease, next attempt, and last error support durable lifecycle work.

Lifecycle work verifies lease ownership under a row lock and holds that lock through provider calls.
Release requests invalidate older leases and schedule an immediate check.
Order fulfillment also verifies its lease under a row lock through routing and local activation.
Routing failures roll back that local progress; recovery discovers the existing provider DID again.

- `status`: `active` -> `release_scheduled` -> `released`. A number the customer releases keeps
  working until its paid billing period ends, and only then is it released at the provider.
- `e164` is unique among unreleased rows only, because the provider may sell a released number
  again.
- `didww_did_id` is the provider's DID id.

## DID provider

`src/didww.ts` is the only code that talks to DIDWW.

- Provider responses are validated with zod at the boundary. A provider error, timeout, or
  unexpected response becomes `502 BAD_GATEWAY`.
- `available_dids` can only be filtered by DID group. A search first finds the matching
  `did_groups` (country, group type, prefix), keeps those whose area name contains `city`, then
  reads their numbers until `limit` is reached.
- Group types offered to customers: `Local` (`local`) and `Toll-free` (`toll_free`). `National`
  numbers are the course's real phones and are not sold.
- Country and group type ids are cached per process. Failed lookups are not cached.

## Purchase processing

Provider inventory details determine number kind and SKU; customers cannot select a price or sell
National numbers through this API. The configured existing inbound trunk is verified before
Billing is called. Billing owns proration, card collection, and the number subscription. Paid or
explicitly deferred coverage permits fulfillment; a pending payment never starts a provider order.

A compare-and-set transition reserves submission before `POST /orders`. The purchase UUID is sent
as `external_reference_id`. An uncertain response stays `submitting` without blindly repeating
the provider POST. A stored provider order ID permits status polling on repeated purchase requests.
Completed orders become owned numbers only after the exact DID is verified and assigned to the
configured trunk. Routing retries reuse the existing provider order. PBX destination configuration
is owned by PBX.

A background worker resumes unfinished orders after process restarts. Unknown submissions are
looked up by their exact external reference; one matching order is adopted. The worker never
repeats an uncertain provider POST. Multiple matches or an outcome that remains unknown require
review and preserve the number claim. Pending payments expire after the order deadline; background
reconciliation does not start another attempt after a card decline. Timing is defined in `src/orders.ts`.

Definitive provider failures request Billing compensation. The order becomes `compensated` and
releases its number claim after Billing confirms the credit or refund. Pending compensation keeps
the claim reserved. Failed refunds or ambiguous financial outcomes become `needs_review`.
Routing errors keep the existing DID and retry its trunk assignment. A canceled provider order
that still owns DIDs requires review before any refund.

## Renewal and release

Verified provider routing records fulfillment in Billing before number activation. Recurring
invoices renew only fulfilled number purchases. The lifecycle worker also synchronizes existing
active numbers' fulfillment and coverage with Billing. A number without a linked purchase requires
review rather than a guessed release deadline.
Interrupted orders refresh expired coverage from Billing before deciding that fulfillment is too late.

`src/lifecycle.ts` uses expiring database leases to reconcile active and scheduled numbers across
workers and restarts. Provider renewal is enabled with `terminated: false` and
`billing_cycles_count: null`. These are desired-state updates; no new number order is submitted.
Stopping the base plan also stops number renewal in Billing and is reflected by this worker.
Successful checks wait for the next lifecycle deadline, capped by a periodic check for Billing plan
cancellations. Failures use a short retry; timing is defined in `src/lifecycle.ts`. Acquiring a lease
rechecks the next attempt time so replicas skip work already rescheduled by another worker. A release
request schedules an immediate check.

At `releaseAt`, the worker disconnects the inbound trunk and disables provider renewal. DIDWW
termination takes effect at the provider's billing boundary, which can differ from the customer's
coverage boundary. The local number stays `release_scheduled` until provider expiration or a
missing DID confirms reclamation. A blocked DID alone does not confirm release. The originating number claim is closed in the same
transaction that marks it released. Uncertain PATCH responses are reconciled by reading the DID
before retrying, preserving idempotence. Provider failures retain the claim and schedule another
attempt. A mismatched DID identity or unexpected schema leaves the record for retry and review.

Lifecycle attributes and semantics follow the [DIDWW Update DID API](https://doc.didww.com/api3/2026-04-16/inventory-resources/did/update-did.html).

## Configuration

| Variable         | Source                                                                       |
| ---------------- | ---------------------------------------------------------------------------- |
| `DIDWW_URL`      | Platform option `didwwUrl` (ConfigMap). No trailing slash.                   |
| `DIDWW_API_KEY`  | Secret `pbx-didww`, key `apiKey`. Only provisioning receives it.             |
| `DIDWW_TRUNK_ID` | Existing owned inbound trunk ID; empty disables purchases before collection. |
| `BILLING_URL`    | Internal Billing HTTP origin for authenticated RPC.                          |
| `DATABASE_URL`   | Secret `pbx-provisioning-database`.                                          |

`scripts/secrets.ts` requires `DIDWW_API_KEY` (the api-key from the Course Services tab) when
generating cluster secrets.

## Local development

Set `DIDWW_API_KEY` in `.env` before `pnpm dev:init`. The local cluster uses the production
PostgreSQL role/schema declarations and keeps its state across restarts. See the root README for
startup and certificate trust instructions.

Never place orders or release numbers against the course provider from tests or scripts: every
number is charged to the team's provider balance every 7 days.

## Tests

- Unit: `services/provisioning/test/didww.test.ts`, against a fake DIDWW.
- Integration: `test/integration.test.ts` runs a fake DIDWW and payment gateway. It covers payment
  gating, duplicate requests, unsupported inventory, trunk validation, routing retries, and unknown
  submission outcomes. It never calls the course provider.

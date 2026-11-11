# PBX implementation and deployment handoff

Last updated: 2026-11-10.

This document is for a developer or agent with no access to the design conversation. Paths are relative to the repository root unless stated otherwise. Read this document together with the referenced source files; schemas, contracts, and the course specification remain their respective sources of truth.

## 1. Start here: what state is this project actually in?

**The new implementation is a working HTTP/event vertical slice, not a working end-to-end telephone system and not a course-complete PBX.**

The following exist in the new root pnpm workspace:

- A lightweight website with signup/login, administrator member creation, extension creation/assignment, browser softphone setup code, extension listing, and call-history display/search.
- An Identity service implementing opaque sessions and single-business users.
- A PBX configuration service implementing extensions and administrator assignments.
- A Telephony runtime service with a local SIP-directory projection, FreeSWITCH directory XML rendering, and durable receipt of FreeSWITCH-style CDRs.
- A Calls/media service implementing asynchronous call-session/leg persistence and searchable, paginated call history. Its media/voicemail responsibilities are **not implemented yet**.
- A Billing service with a public price list, intake of potentially billable call legs, and pure rating, billing-period and proration functions (section 6.5). Accounts, payments, invoices and delinquency are **not implemented yet**.
- RabbitMQ outbox/inbox delivery between those services.
- Separate Drizzle schemas/migrations, application derivations, and OCI images for each deployable.
- A NixOS `platform` role that declares k3s, PostgreSQL and RabbitMQ operators/resources, secrets references, images, deployments, Services, ingress, and an ingress NetworkPolicy.

The following do **not** exist in that new deployment:

- A deployed Kamailio/RTPEngine/FreeSWITCH call path, SIP registrations, or verified real browser/desk-phone calls.
- Feature dialplans, IVRs, ring groups, business hours, forwarding, caller blocklist, PSTN routing, or vendor integrations.
- Number purchasing/releasing, billing accounts, card onboarding, payments, invoices, included-minute allocation, financial restrictions, or support tickets.
- Voicemail, recordings, audio uploads/downloads, or deployed object storage.
- A completed three-node cluster, tested failover, backups, load-test evidence, or a verified VM rollout.

**Nothing was deployed to the user's VMs during this work.** No SSH target or actual public hostname was supplied. NixOS system/image builds and local Docker-backed tests are not evidence that the Kubernetes operators, ingress, or SIP/media networking have run on the actual infrastructure.

The immediate objective is to get a genuinely usable end-to-end system on the VM infrastructure soon, by extending this slice rather than building more infrastructure frameworks.

## 2. Requirements and working instructions

Read these first:

1. `AGENTS.md`: project instructions, including pure Nix evaluation, `nix fmt`, `nix flake check`, Rust dependency/version/module conventions, and documentation policy.
2. `doc/requirements/PROJECT.md`: authoritative course requirements, including prices, billing rules, API discovery, telephony behavior, and exact UI test IDs.
3. `doc/requirements/AGENTS.md`: corrections/addenda that override incompatible assumptions in the original code.
4. `doc/requirements/DOCUMENTATION.md`: final documentation requirements.

Important addenda:

- Each website user belongs to exactly one business. Signup creates that business's administrator; administrators create members. Members do not sign up independently.
- All tenants share **one SIP domain/realm**, with globally unique SIP usernames. The authenticated SIP identity is mapped to its tenant using database-backed information.
- Calls between users in the same tenant are routed directly, without feature dialplans. In the intended architecture that means through Kamailio's registered-contact routing, not through FreeSWITCH feature handling.

Do not confuse a user's business membership with the shared SIP realm: one realm serves many separate businesses.

Repository/process constraints:

- Do not introduce emojis in code.
- Use existing libraries and idiomatic framework/Nix features instead of hand-built infrastructure glue.
- Do not create additional documentation files unless the user asks. This handoff was explicitly requested. The main README still needs updating when the new path is usable.
- Preserve unrelated user work. There was already a staged/modified `doc/requirements/AGENTS.md` before implementation started; it was not authored as part of this implementation.
- No implementation commits were made. Much of the new code is still working-tree work. New paths were marked **intent-to-add** so normal Git-backed Nix flake evaluation can see them; their contents were not staged as a commit. Inspect `git status` and the staged diff rather than assuming a clean repository.
- The user authorized deleting replaced/obsolete code because an older branch preserves it. Delete code as a replacement becomes usable; do not retain duplicate active deployment paths merely for sentimentality. Do not delete remaining legacy functionality before porting or deliberately replacing it.

No `CONTEXT.md` or ADR directory was present during the initial exploration. This document records the conversation's decisions, not an existing ADR system.

## 3. User decisions to preserve

### 3.1 Scope and simplicity

The user wants the simplest implementation that satisfies the course specification. Specifically:

- No client API keys: virtual customers can use REST or Playwright and authenticate with their website session token.
- No password-recovery/reset-email system unless a requirement emerges. Do not add mail delivery, recovery-token tables, account switching, or a general identity platform preemptively.
- Members are assigned an extension by an administrator. Current implementation permits at most one extension per user and permits unassigned extensions. An administrator can assign themselves an extension too.
- The frontend should call the public REST interface for approximately all operations. Do not import database schemas, backend service implementations, or server actions into the website.
- Browser Stripe.js and SIP/WebRTC signaling/media are expected exceptions to ordinary REST operations.
- Use Hono for HTTP routing, oRPC for typed contracts/internal RPC, tsdown for Node bundles, Vite for browser builds/development, Vitest for tests, and Oxlint for diagnostics.
- The frontend uses React with TanStack Router (file-based routes, not TanStack Start), Query, and Form/Zod. Keep the frontend thin rather than adding a second application backend or server actions.
- Keep TypeScript strictness and the separate browser/Node type environments described in section 10.1. Fix diagnostics with validation/narrowing rather than blanket assertions or disabling checks.
- Prefer meaningful integration/domain tests. The user explicitly rejected brittle tests that just reassert a generated configuration's constant field values or resource counts.
- Regression tests should cover observed/reproduced bugs, not assert the absence of removed behavior. Keep useful user-flow/security coverage; speculative race cases, duplicate execution modes without a concrete failure to reproduce, and implementation-shape checks added solely to protect a refactor are unnecessary.

### 3.2 Authentication and credentials

- Website passwords use Argon2id.
- HTTP authentication uses one opaque session token: an HttpOnly cookie in browsers or the same token in an `Authorization: Bearer` header for REST clients.
- SIP authentication remains standard SIP digest for browser and physical softphones alike.
- Generate a strong SIP password on extension creation, return plaintext **only in that creation response**, and retain its digest HA1 rather than plaintext.
- A SIP digest verifier cannot be replaced with an ordinary Argon2id password hash. The current compatibility choice is `MD5(username:shared-realm:password)`; validate digest settings with actual clients when integrating Kamailio.
- Linphone's normal password field takes the original generated password, not the HA1 string.
- SIP.js supports `authorizationHa1`. The user accepted returning HA1 from a session-authenticated bootstrap operation **only for the caller's assigned enabled extension**, so the browser can register after a reload without knowing the original password.
- HA1 is a usable authentication secret. Do not log it, expose it in ordinary extension listings, cache its HTTP response, or persist it in browser storage.
- Do **not** bypass browser SIP authentication based on ingress/source IP. A proxy IP authenticates infrastructure, not the user behind it; NAT and changing addresses also make that approach fragile. This would create impersonation/toll-fraud risks.
- SIP signaling authentication and the negotiated media path are separate concerns. Standard digest does not prevent direct media where compatible, although RTPEngine anchoring/transcoding is intended for the required codec interoperability.

### 3.3 Deployment

- Initial deployment should work on one VM without a dedicated operations machine.
- Planned infrastructure is at least three 2-vCPU/4-GB machines running k3s in HA server mode.
- One replicated PostgreSQL cluster is acceptable, using schema/role ownership to isolate modules.
- RabbitMQ was selected for durable events. k3s itself is discovery/networking/scheduling, **not** durable messaging.
- Existing application data may be discarded/reseeded. No live-data migration or preservation of old SIP passwords is required.
- There is no authorization here to reset arbitrary VM disks, delete unrelated data, reveal secrets, or deploy to an inferred host. Obtain actual rollout details from the user first.

## 4. Intended service split versus what has been implemented

The proposed target split was accepted as a reasonable direction. The first four backend services and an initial Billing slice have been implemented; do not confuse the target table below with existing directories or migrations.

| Target module       | Intended authoritative ownership                                                                                                                     | Current state                                                                     |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| Identity            | Business identity/timezone, users, website passwords, sessions                                                                                       | Implemented initial slice in `services/identity/`                                 |
| PBX configuration   | Extensions/SIP credentials, assignments, forwarding, ring groups, IVR versions, schedules, number destinations, blocklist, configuration publication | Extensions/assignments only in `services/pbx/`                                    |
| Number provisioning | DID inventory, provider orders/operations, activation/release lifecycle, fulfillment of billing authorizations                                       | Not implemented                                                                   |
| Billing             | Catalog/prices/rate versions, subscriptions, periods, purchases, usage rating/allowances, invoices, payment attempts, financial entitlements         | Price list, usage-leg intake, pure rating/period functions in `services/billing/` |
| Telephony runtime   | Runtime configuration activation and consumer-owned projections used by Kamailio/FreeSWITCH                                                          | Directory projection/XML/CDR intake only in `services/telephony/`                 |
| Calls and media     | Call sessions/legs/history, mailboxes/messages, recordings, audio assets/object metadata                                                             | Call history only in `services/calls-media/`                                      |
| Support             | Tickets, opening user, business attribution, open/closed state                                                                                       | Not implemented                                                                   |

Number provisioning could be folded into PBX configuration if that materially simplifies the MVP. The reason to separate it is its carrier-operation/retry lifecycle, not a desire to maximize process count. Discuss a significant ownership change with the user rather than mechanically creating seven empty services.

Ownership rules:

- One authoritative owner per fact. For example, Identity owns business timezone; Billing must own delinquency/financial outbound permission; PBX owns forwarding configuration.
- No cross-module SQL joins or foreign keys. An external UUID is a reference, not a license to query its owner's schema. Local relationships can and should use local foreign keys.
- Consumers own their projections and their Drizzle definitions. Do not reintroduce a shared `@pbx/db` exporting everybody's tables.
- Share contracts, pure domain libraries, and small infrastructure helpers. Do not share backend implementations through the web package.
- Normal call-time XML rendering must not synchronously assemble data from Identity, Billing, PBX, and Numbers. It should consume local runtime projections.
- Live mailbox commands such as `*98` save/delete must go to the mailbox owner; they must not mutate a stale rendering projection.

## 5. Repository map and entry points

The **repository root** is the new pnpm workspace. `frontend/` and `demo/` are legacy/reference implementations, not members of this new workspace.

| Path                                                    | Purpose                                                                                       |
| ------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `package.json`, `pnpm-workspace.yaml`, `pnpm-lock.yaml` | Root tooling and workspace membership: `apps/*`, `services/*`, `packages/*`                   |
| `tsconfig.base.json`, `tsconfig.json`                   | Shared strict compiler settings and the Node/tooling/test project                             |
| `apps/web/tsconfig.client.json`                         | Separate browser-only type-checking project                                                   |
| `apps/web/`                                             | React/TanStack/SIP.js website with a thin Hono static/OpenAPI host                            |
| `services/identity/src/main.ts`                         | Identity HTTP/oRPC handlers and startup                                                       |
| `services/pbx/src/main.ts`                              | Extension commands, assignment validation, softphone bootstrap                                |
| `services/telephony/src/main.ts`                        | Directory projection consumer, runtime status, XML and CDR HTTP adapters                      |
| `services/telephony/src/xml.ts`                         | Pure directory XML rendering and not-found response                                           |
| `services/telephony/src/cdr.ts`                         | FreeSWITCH CDR normalization/validation                                                       |
| `services/calls-media/src/main.ts`                      | Accounting-event consumer and history search                                                  |
| `services/billing/src/main.ts`                          | Usage-leg consumer, public price list, account status                                         |
| `services/billing/src/rating.ts`, `period.ts`           | Pure call rating, billing periods and proration (big.js, temporal-polyfill)                   |
| `services/billing/rates/`                               | Course PSTN vendor rate decks, shipped with the billing bundle                                |
| Each `services/*/src/schema.ts`                         | That service's own Drizzle schema, including local projections/messaging tables               |
| Each `services/*/drizzle/`                              | Generated, checked-in SQL migrations and Drizzle metadata                                     |
| `packages/contracts/src/api.ts`                         | Zod schemas and public/internal oRPC contracts, REST routes/descriptions                      |
| `packages/contracts/src/index.ts`                       | Shared domain types, validated event envelope/payloads, subscriptions                         |
| `packages/runtime/src/http.ts`                          | Hono setup, oRPC mounting, request context, internal-token guard, safe database-error mapping |
| `packages/runtime/src/auth.ts`                          | Session extraction, Argon2id helpers, SIP HA1, typed Identity RPC client                      |
| `packages/runtime/src/database.ts`                      | Postgres/Drizzle connection and locked migration execution                                    |
| `packages/runtime/src/messaging.ts`                     | Per-owner messaging-table factory and RabbitMQ/outbox/inbox behavior                          |
| `packages/build/src/index.ts`                           | Shared declarative tsdown server configuration, including migration copying                   |
| `apps/web/src/client/main.tsx`, `router.ts`             | React StrictMode entrypoint, Query provider, and typed TanStack Router setup                  |
| `apps/web/src/client/routes/`                           | Auth pages and persistent authenticated layout with dashboard/members/extensions/calls        |
| `apps/web/src/client/api.ts`                            | Same-origin typed REST client, oRPC Query utilities, and non-persisted query cache            |
| `apps/web/src/client/forms.tsx`                         | Shared TanStack field bindings, validation display, pending-submit UI, and submission errors  |
| `apps/web/src/client/authentication.ts`                 | Shared login/signup completion: discard tokens, reset forms, clear caches, and navigate       |
| `apps/web/src/client/phone.ts`, `softphone.tsx`         | SIP transport/media lifecycle and React softphone controls                                    |
| `apps/web/src/client/routeTree.gen.ts`                  | Checked-in generated routing types/tree; regenerated by the Vite Router plugin                |
| Each deployable's `tsdown.config.ts`, `package.nix`     | Its Node build configuration and independent Nix application derivation                       |
| `apps/web/vite.config.ts`                               | Browser-only build and local API-development proxy configuration                              |
| `flake/packages/node-*.nix`, `workspace-check.nix`      | Shared dependency cache, selected-source builds, image construction, workspace checks         |
| `flake/platform.nix`                                    | Exposes separate applications/images as flake packages                                        |
| `flake/nixos/roles/platform/default.nix`                | Native NixOS/k3s integration and PBX options                                                  |
| `k3s/infrastructure.nix`                                | Declarative PostgreSQL/RabbitMQ resources and ingress NetworkPolicy                           |
| `k3s/services.nix`                                      | Declarative per-image deployments, migration init containers, Services, public ingress        |
| `scripts/bootstrap.sql`                                 | Privileged first-database initialization for service roles/schemas and `pg_trgm`              |
| `scripts/secrets.ts`                                    | Explicit first-time generation of a Kubernetes Secret manifest; never automatic rotation      |
| `test/integration.test.ts`                              | Real PostgreSQL/RabbitMQ integration suite and application-process lifecycle                  |

Service `main.ts` files currently combine startup and handlers. There is no elaborate framework of injected repositories or independently running workers. Introduce additional seams only when they make the next real feature/test simpler.

## 6. What the current services do

### 6.1 Identity

Schema: `services/identity/src/schema.ts`.

- `businesses`: ID, name, immutable-at-the-interface timezone, creation timestamp. There is no billing status here.
- `users`: globally unique normalized email, one required local business FK, name, Argon2id hash, `admin`/`member` role, optional disabled timestamp.
- `sessions`: hashed token primary key, local user FK, expiry; indexed for expiry lookup/maintenance.

Behavior:

- Signup transactionally creates business + administrator, then creates a login session. It **does not collect a card, select/charge a plan, or orchestrate financial onboarding**. The API/UI identify it as a development slice.
- Administrators can create members, not arbitrary extra administrators through the member-creation endpoint.
- Sessions last seven days. Raw 32-byte random tokens are returned for REST clients and sent as browser cookies; only SHA-256 hashes are stored in PostgreSQL.
- Each lookup checks the session expiry and current user's disabled state/role.
- Logout deletes the session and expires the cookie. There is no refresh endpoint, account switcher, client API-key table, or password recovery.
- Password derivation uses Node's native Argon2id with 64 MiB memory, three passes, one lane, a 16-byte random salt, and a 32-byte tag. Two concurrent password operations per process are permitted; excess work gets 429. This is a memory-concurrency guard, not a distributed brute-force limiter.
- User/session disabling exists in schema/lookup behavior, but administrative user-disable/delete endpoints are not implemented.

Cookie handling was changed in an earlier continuation:

- Serialization uses Hono's `generateCookie` from `hono/cookie`.
- Header parsing uses Hono's `parse` from `hono/utils/cookie`, because the oRPC context carries standard `Headers`, not a Hono `Context`.
- `SESSION_COOKIE` is shared in `packages/runtime/src/auth.ts`.
- Cookie settings remain host-only, `Path=/`, HttpOnly, SameSite=Lax, with Secure enabled for an HTTPS `PUBLIC_ORIGIN`; logout uses Max-Age zero.
- Hono also has `getCookie`, `setCookie`, `deleteCookie`, and signed-cookie helpers for handlers that have a Hono context. No extra cookie library or signed-session-token scheme was needed.

### 6.2 PBX configuration

Schema: `services/pbx/src/schema.ts`.

`extensions` contains authoritative IDs/business IDs, a nullable globally unique assigned-user ID, tenant-local extension number, display name, globally unique SIP username, secret HA1, enabled state, and monotonically increasing revision.

- `(business_id, number)` is unique.
- `assigned_user_id` uniqueness implements at most one extension per user; null permits unassigned extensions.
- Cross-service user IDs have no SQL FK. Assignment calls Identity's typed internal RPC and verifies same-business membership.
- Extension numbers are currently 2–8 digits. Username is generated from a UUID (`e_...`), independent of the short extension number or business name.
- Creation generates a random SIP password, persists only HA1, and writes an `extension.upserted` outbox row **in the same transaction**.
- Creation returns plaintext password once, realm, and `provisioningStatus: pending`. This is not a claim that Kamailio is running or that the directory projection has caught up.
- List responses omit HA1 and never return the original password.
- PATCH can change display name, assignment, and enabled state, increments the revision, and emits a new full snapshot atomically.
- There is no delete/renumber/credential-rotation interface or extension-capacity billing enforcement yet.
- Members may list business extensions; only admins create/update them. Softphone bootstrap only returns the caller's own enabled assigned extension.

Softphone bootstrap returns extension identity, SIP username/domain, WSS URL, and `authorizationHa1`. It is served with no-store caching. It currently reads PBX's authoritative row, **not** telephony activation state; a newly created browser extension can attempt registration before its projection is ready. Handle that provisioning race when real SIP registration is added.

### 6.3 Telephony runtime

Schema: `services/telephony/src/schema.ts`.

- `sip_directory` is a consumer-owned copy of extension snapshots, not a view joining PBX/Identity tables.
- `cdr_receipts` stores normalized accounting payloads, deduplicated by `(source, source_leg_id)`.
- Local messaging tables hold inbox deduplication and outbox delivery state.

Directory behavior:

- `extension.upserted` consumers apply a full snapshot only if its revision is newer and its existing business attribution agrees.
- Older snapshots cannot re-enable a disabled extension.
- Runtime REST status returns applied revision/enabled state for an extension in the caller's business. A missing/unapplied extension returns 404.
- FreeSWITCH directory XML is rendered only for an enabled known SIP username and matching shared realm.
- The XML includes digest HA1 and business/extension channel variables. Display fields are escaped.
- **Dialplan rendering is not implemented**: unknown sections/destinations return FreeSWITCH not-found, not a generic permissive bridge.

CDR behavior:

- An authenticated HTTP adapter accepts JSON, or a form body containing a serialized `cdr` JSON value.
- It validates/normalizes FreeSWITCH `variables`, then atomically persists a unique receipt and `call.leg.ended` outbox event.
- HTTP 202 means the normalized receipt/event were committed. It does not mean the event was published, history updated, or the leg rated.
- Duplicate delivery returns `stored: false`; first delivery returns `stored: true`.
- B-leg records are **not discarded**. External legs from forwarding, simultaneous ringing, and transfer will need distinct billable accounting.
- Required attribution includes a valid call UUID, business UUID, business-relative direction, valid start/end times, and a coherent answer-time ordering. `billsec` must be a nonnegative safe integer.
- Correlation uses `pbx_session_id` when supplied, otherwise the channel UUID. Caller/callee, extension, DID, external-leg marker, and vendor come from the documented `pbx_*` variables/fallbacks in `src/cdr.ts`.
- `pbx_vendor` must be `us` or `intl`, and is required when `pbx_external` is true; otherwise the CDR is rejected with a 400 naming the problem. Billing picks the vendor rate deck from it, so a typo must fail loudly at intake. FreeSWITCH must therefore retry rejected CDR deliveries once its configuration is fixed.
- `pbx_external` is true only for the literal string `"true"`; outgoing SIP B-leg status alone does not identify an external PSTN leg.
- The schema permits `kamailio` accounting events, but **there is no Kamailio accounting intake/producer yet**.

Integration blockers: actual FreeSWITCH scripts/config do not yet supply these variables to this new adapter; native XML-curl/CDR authentication needs to be reconciled with the current internal Bearer-token guard. Do not assume old Basic-auth or unauthenticated XML configuration already works.

### 6.4 Calls and media

Schema: `services/calls-media/src/schema.ts`.

- `call_sessions`: stable correlation ID, business attribution, earliest start and latest end seen across legs.
- `call_legs`: local ID, local session FK, external business/extension references, unique producer/source-leg identity, direction/parties/DID/vendor, timestamps, answered seconds, outcome, and nullable cost/charge cents.
- Inbox transaction deduplicates events. Session span updates and insertion of a unique leg occur in that same transaction; duplicate legs are ignored.
- API history currently returns **legs**, not an aggregate call-session detail view. Do not silently sum A/B legs when implementing invoices or a future session-oriented UI.
- Cost/charge are null because rating is not wired yet (section 6.5). Null means pending/unknown, not free.
- `cost_cents`/`charge_cents` are SQL `numeric` and appear in the API as exact decimal strings (for example `"6.6"`), agreed with the calls-media owner. Per-leg amounts are often fractional cents; only invoice totals are rounded. The driver returns numeric as a string; never convert it with `Number()` for arithmetic.
- Search supports literal partial caller/callee matches (escaping SQL wildcard characters), direction, outcome, extension ID, and start-time bounds.
- Pagination is keyset-based using descending `(ended_at, id)`, default 50/max 100, with an opaque continuation cursor.
- B-tree indexes support business/newest-first access; caller/callee GIN trigram indexes support substring search. `pg_trgm` must be installed by bootstrap.
- There are no voicemail, recording, audio-asset, object-storage, or media-download tables/endpoints yet despite the service's intended name.

Review additional accounting consistency as real producers arrive: duplicated business IDs on sessions/legs are not enforced by a composite FK, and answered-second/timestamp consistency is only partially validated. Stable correlation/source-leg identities and tenant attribution must come from trusted producers, not arbitrary public SIP headers.

### 6.5 Billing

Schema: `services/billing/src/schema.ts`. Pure logic: `src/rating.ts`, `src/catalog.ts`, `src/period.ts`, `src/decimal.ts`.

- `accounts`: business ID primary key, `active`/`past_due` status, copied timezone, revision. **Nothing creates rows yet**, so `GET /billing/account` returns 404 for every business. How Billing learns about a new business (business ID, timezone, signup time) is still undecided with the Identity owner: a `business.created` event published on signup, or an Identity internal RPC that Billing calls when the customer starts card registration. Either way the timezone is copied into Billing, since it is immutable and period closing must not depend on Identity being up. This blocks accounts, card onboarding, plans, included minutes, invoices and delinquency.
- `usage_legs`: consumer-owned copy of potentially billable legs from `call.leg.ended` (queue `billing.legs`): placed external legs and incoming legs to a DID. Internal legs are skipped because they are always free. Unique on `(source, source_leg_id)`, so redelivered accounting is stored once.
- Money: big.js in strict mode (throws on JavaScript number inputs), chosen over decimal.js for that reason. Amounts travel as decimal strings and are stored as SQL `numeric`. Oxlint forbids `Number`, `parseFloat`, `parseInt` and implicit number coercion under `services/billing`. Overcharging a course customer is disputed and costs the excess plus a $15 fee, so rounding always favors the customer.
- Rating (`rateLeg`, not yet wired to `usage_legs`): 30/6 on answered time; vendor cost per answered second without 30/6; the longest prefix across both course rate decks picks the vendor and rate; shared included US minutes first, then per-minute; international and incoming toll-free always per-minute; prices above course ceilings are refused; legs without a vendor, without a route, or whose vendor disagrees with the route are returned as `unrateable` instead of guessed. Per-leg charges need no rounding because billable time is a multiple of 0.1 minute.
- Routing rules from the instructor on Piazza: the US vendor serves only the 50 states and DC; Puerto Rico, USVI, Guam and other non-US NANP codes are international (no included minutes, need the international add-on); destinations missing from the international deck have no route (the vendor returns 404) and must be blocked.
- Rate decks: `services/billing/rates/*.csv`, copied from the Course Services tab, read with csv-parse with casting disabled, and shipped next to the bundle through the shared build config's `assets` option and the Nix source filter.
- Prices (`pricing` in `src/catalog.ts`, per seven-day period): plan $9.99 with 2 extensions and 500 shared US minutes, extension $4.99, local number $2.29, toll-free number $3.29, international calling $1.99, call recording $1.99, US overage $0.02/min, incoming toll-free $0.04/min, international 3x the vendor rate with a $0.03/min minimum. Chosen below the ceilings to compete while covering each item's cost. The service refuses to start if any price exceeds its ceiling.
- Periods (`periodContaining`): seven days from local midnight on the signup weekday in the account's timezone, computed with temporal-polyfill (Node 24 has no built-in Temporal), so DST weeks are 167 or 169 hours.
- Proration (`proratedCents`): linear over real elapsed time, rounded down to whole cents. The course gateway rejects charges below $0.50 with `amount_too_small` (verified), so `chargeableNow` defers smaller prorated amounts to the next invoice; the customer must be told when this happens.
- Not implemented: account provisioning, Stripe customers/SetupIntents/PaymentIntents, subscription items and purchases, included-minute balance with row locking, `call.leg.rated` events to calls-media, period closing, invoices, payment retries (including 3-D Secure `requires_action`), past-due blocking and entitlement events to Telephony/PBX.

## 7. Interfaces, request handling, and browser behavior

The canonical contracts and descriptions are `packages/contracts/src/api.ts`; do not maintain a second handwritten OpenAPI document.

OpenAPI represents cookie authentication using its standard `apiKey` security-scheme type. That describes the opaque session cookie; it is not a customer API-key product, table, or separate authentication mechanism.

Implemented public REST paths (prefix `/api/v1`):

| Method    | Path                       | Behavior                                        |
| --------- | -------------------------- | ----------------------------------------------- |
| POST      | `/auth/signup`             | Development business/admin creation + session   |
| POST      | `/auth/login`              | Session creation from email/password            |
| POST      | `/auth/logout`             | Session revocation/cookie expiration            |
| GET       | `/auth/me`                 | Current actor/business/role                     |
| GET, POST | `/users`                   | Admin list/create members                       |
| GET, POST | `/extensions`              | Business list/admin creation                    |
| PATCH     | `/extensions/{id}`         | Admin update                                    |
| GET       | `/me/softphone`            | Secret bootstrap for assigned enabled extension |
| GET       | `/runtime/extensions/{id}` | Applied runtime revision                        |
| GET       | `/calls`                   | Search/paginate completed call legs             |
| GET       | `/billing/catalog`         | Public price list; no authentication            |
| GET       | `/billing/account`         | Billing status; 404 until accounts are created  |

Internal interfaces:

- Identity oRPC under `/internal/rpc`: `introspect` a session and look up a user for assignment validation. These are typed RPC procedures, not the public REST paths.
- Telephony Hono adapters: POST `/internal/freeswitch/xml` and POST `/internal/freeswitch/cdr`.
- Shared `INTERNAL_TOKEN` protects internal operations; this is an infrastructure credential, **not** a resurrected customer API-key mechanism.

HTTP characteristics:

- Hono provides the server/router; oRPC `OpenAPIHandler` exposes REST and `RPCHandler` exposes internal RPC.
- Request context carries inbound `Headers` and mutable response headers, used for setting the login cookie.
- Control-plane services ask Identity over typed oRPC for current session authorization. Identity is therefore a synchronous dependency of those APIs; directory XML itself does not call it.
- Mutating requests with an Origin must match `PUBLIC_ORIGIN`; public API mutations require application/json to reject browser form-based CSRF. Browser cookies are SameSite=Lax as another protection. Nonbrowser REST clients may omit Origin.
- Body limit is 1 MiB. Responses are no-store. PostgreSQL unique violations become 409 through the shared middleware.
- `/healthz` checks the process; `/readyz` checks SQL where applicable. Broker loss currently terminates broker-using processes rather than leaving a separate independently healthy worker.

Website details:

- `apps/web/src/main.ts` serves static built assets and generates OpenAPI 3.1 at `/openapi.json` from all public contracts.
- It has **no database credentials or backend implementations**.
- It is not a general reverse proxy. Production API routing is supplied by Traefik; local development routing is supplied by Vite's proxy config. Running the web server alone does not create `/api/v1` implementations.
- `apps/web/src/client/api.ts` uses an oRPC OpenAPI client over the actual public REST interface, with an absolute same-origin API URL, not private in-process backend calls. The real-browser tests caught and fixed the earlier relative-base-URL failure.
- The UI is React with file-based TanStack Router routes: `/login`, `/signup`, `/`, `/members`, `/extensions`, and `/calls`. The `_authenticated` layout loads the current actor, redirects unauthenticated visitors, gates the member page for administrators, and owns the persistent softphone. Backend authorization remains authoritative.
- TanStack Query owns server-data caching/invalidation; its oRPC integration uses the existing REST client. TanStack Form/Zod owns input state/validation. Call-history search is stored in typed URL search parameters and survives reloads. Styling remains ordinary CSS and small presentational components, suitable for later replacement with a Mantine-like library.
- Session tokens are discarded from API results and remain in HttpOnly cookies. Password-bearing submissions, softphone HA1 bootstrap, and creation-only SIP passwords bypass Query's query/mutation caches. New-extension credentials live only in their mounted creation component and disappear on dismissal/navigation/logout. Cache data is not persisted to browser storage; logout/account changes cancel outstanding queries and clear Query/router caches.
- SIP.js is configured with assigned identity/HA1, disabled built-in/config logging, WSS transport, and audio-only WebRTC. It keeps authentication material in memory.
- `phone.ts` owns SIP/media independently of route/query changes. The React wrapper starts/stops it in an effect, aborts pending bootstrap on disposal, suppresses late startup, and avoids transport I/O during StrictMode's trial mount. Navigating between authenticated pages or refetching server data does not recreate the phone; reconnect is explicit. Registration state comes from SIP.js, not merely sending REGISTER.
- Dial/answer/hangup, hold, transfer and DTMF controls/test IDs remain. Browser tests exercise registration and logout against a **simulated SIP registrar** in the production browser build, but real digest negotiation, calls, RTP/media, transfer, and DTMF have **not** been verified. SIP continuity across navigation, development-mode StrictMode behavior, and bootstrap cancellation are not covered by the current trimmed suite.
- The Hono host serves SPA deep links while returning 404 for missing assets and unimplemented `/api`/`internal` routes instead of hiding those failures behind HTML.
- UI feature coverage is incomplete even for some REST updates: for example, assignment/enabled-state PATCH exists but there is no complete management UI for all changes.

Use the exact required test IDs from `doc/requirements/PROJECT.md` when completing the frontend. Playwright now covers real HTTP user flows, but do not mistake registration with a simulated registrar or presence of buttons/IDs for a real SIP/media end-to-end call test. The existing CSP deliberately does not allow inline styles; review a future UI framework's styling requirements rather than silently weakening it.

## 8. Messaging and consistency model

Implementation: `packages/runtime/src/messaging.ts`; wire schema: `packages/contracts/src/index.ts`.

Current exchange is durable topic exchange `pbx.events`. Current durable quorum queues/bindings:

| Queue                  | Routing key          | Producer             | Consumer    |
| ---------------------- | -------------------- | -------------------- | ----------- |
| `telephony.extensions` | `extension.upserted` | PBX                  | Telephony   |
| `calls_media.legs`     | `call.leg.ended`     | Telephony CDR intake | Calls/media |
| `billing.legs`         | `call.leg.ended`     | Telephony CDR intake | Billing     |

Each has a durable sibling `.failed` queue. Queue topology is declared before publishers proceed, including when another service has not started yet, so an early event is not lost merely because its consumer was deployed later.

Event envelopes carry UUID event ID, contract version 1, aggregate ID, positive aggregate version, occurrence timestamp, discriminated event type, and validated payload. Extension ID/revision must agree with its envelope; accounting session ID must agree with the aggregate ID.

Delivery flow:

1. A service commits its own authoritative change and local outbox row together.
2. Outbox polling claims a row with `FOR UPDATE SKIP LOCKED`, publishes persistently, waits for publisher confirmation, and then marks it published in the SQL transaction.
3. Consumers validate the event, insert an inbox ID and apply their local change in one SQL transaction.
4. They acknowledge RabbitMQ only after commit.

This is **at least once**, not exactly once. A crash after publish confirmation but before SQL commit can republish an event. Inbox IDs and domain uniqueness/revision checks provide idempotence.

Full extension snapshots permit safe skipping of superseded revisions. Do not copy that rule to delta streams: a delta consumer must detect missing versions/rebuild rather than discard intermediate changes blindly. Call-leg aggregate version is currently 1 and is not a completed ordered call-session event stream.

Important current limitations:

- Broker connect/disconnect/channel failures and outbox/consumer processing failures generally exit the process; Kubernetes restarts it. There is no independently supervised worker with reconnect/backoff yet.
- CDR receipt is transactionally separate from publication/rating, but the Telephony process currently requires the broker to start and exits if the connection closes. Tests prove intake while the **history consumer** is down, not broker-independent intake through a total RabbitMQ outage.
- Schema-invalid events are confirmed into `.failed` and then acknowledged. Database/business-handler failures do not have that same explicit quarantine path; consider RabbitMQ quorum delivery-limit/dead-letter behavior before claiming poison events can never disappear.
- There is no supported projection rebuild/resynchronization tool, outbox/inbox retention policy, dead-letter replay UI, or backlog/freshness monitoring yet.
- Current RabbitMQ connections share the operator-generated default-user credentials. They are not per-service broker identities with restricted bindings. This matters especially because extension snapshots contain HA1. Scope credentials/access as part of production hardening; never broadcast credential events into customer-visible channels.
- Runtime policy projections for paid status, numbers, media, or published IVR releases do not exist yet.

Two driver/version lessons already encountered:

- Raw `postgres` v4 timestamp values must not be assumed to be JavaScript Dates. The outbox publisher explicitly constructs a Date before ISO serialization.
- Avoid double-encoding JSONB when replaying a stored event. The integration replay test uses `INSERT ... SELECT payload` from the original outbox row, not a JSON-stringified copy of an already serialized parameter.

## 9. Database bootstrap and migrations

New database name: `pbx`. Intended deployment is a single PostgreSQL cluster with isolated schemas/roles:

| Service           | Schema        | SQL role            |
| ----------------- | ------------- | ------------------- |
| Identity          | `identity`    | `pbx_identity`      |
| PBX configuration | `pbx`         | `pbx_configuration` |
| Telephony         | `telephony`   | `pbx_telephony`     |
| Calls/media       | `calls_media` | `pbx_calls_media`   |
| Billing           | `billing`     | `pbx_billing`       |

`scripts/bootstrap.sql` is privileged **initialization**, not an idempotent everyday migration script. It revokes public schema creation, installs `pg_trgm`, creates roles/schemas, and assigns ownership. In k3s it is supplied through a ConfigMap referenced by CloudNativePG's native post-init SQL-reference feature. Passwords are supplied separately through operator-managed role secrets.

The service roles currently have database CREATE because Drizzle issues `CREATE SCHEMA IF NOT EXISTS` and PostgreSQL checks CREATE privilege even when the schema already exists. This does not grant access to another owner's existing schemas/tables, but it is broader than a pure DML runtime role. Separate migration/runtime roles could tighten it later; do not describe the current permissions as a complete schema-creation sandbox.

Every backend has `drizzle.config.ts`, `src/schema.ts`, and checked-in `drizzle/` SQL/metadata. A shared messaging-table factory constructs tables **inside the owning schema**, not global shared tables.

Migration entry point is the normal compiled service entry plus `--migrate`. It runs before startup requires broker/public-origin/etc. Thus migration init containers need only `DATABASE_URL`.

- Migration metadata is stored inside the same owner's schema, not one shared `drizzle` schema.
- A per-module PostgreSQL advisory lock and single-connection migration client prevent concurrent replicas/init containers from racing that module's migrations.
- Initial generated SQL was adjusted to `CREATE SCHEMA IF NOT EXISTS`, since bootstrap/migrator already create the schema. Preserve this requirement for future new module initialization.
- Pending-outbox partial indexes were generated as subsequent migrations. The existing migration order matters; do not drop metadata or casually regenerate applied history.
- Generate changes with `pnpm db:generate` or the individual package's script, review SQL, and test against real PostgreSQL. Merely changing TypeScript schema declarations does not update a deployed database.

## 10. Build, lint, test, and packaging workflow

### 10.1 Tools

Pinned versions are in the root/member manifests and lockfile; use them rather than old frontend/demo instructions. The workspace's Node engine range is `^24.11.0 || >=26.0.0`, accommodating native Argon2 and tsdown's runtime requirements. The Nix package/dev environment currently provides Node 24.21. Root `@types/node` is pinned to 24.19.2 to match the deployed Node major rather than permitting Node-26-only APIs. pnpm is pinned to 12.9.0; tsdown is pinned to 0.23.7.

Common commands from the repository root:

```sh
pnpm install --frozen-lockfile
pnpm lint
pnpm typecheck
pnpm test
pnpm build
pnpm exec playwright install chromium
pnpm test:integration
nix fmt
nix flake check
```

`pnpm test` selects Vitest's unit project. `pnpm test:integration` selects the integration project and requires Docker plus Playwright's Chromium installation (install it once with the command above). The integration fixture builds the workspace itself, copies each deployable's `dist` into a temporary directory outside the checkout, starts real temporary PostgreSQL/RabbitMQ containers and those isolated application processes, and cleans them up. This checks that deployment artifacts work without workspace `node_modules`, including migration assets and browser files. A test-only HTTP ingress routes same-origin browser requests to the real owning services; it is not a production proxy. Browser cases use the production frontend artifact. It does not need course credentials or contact the course services.

Compiler configuration is split deliberately:

- `tsconfig.base.json` enables `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `noImplicitOverride`, `noImplicitReturns`, `noFallthroughCasesInSwitch`, `noUnusedLocals`, `noUnusedParameters`, `verbatimModuleSyntax`, `isolatedModules`, and `noUncheckedSideEffectImports`. It also sets ES2024, `noEmit`, and `allowImportingTsExtensions`.
- Root `tsconfig.json` uses NodeNext modules/resolution, ES2024 libraries, and Node types. It covers active workspace Node code, build/database configs, scripts, and tests, excluding generated outputs and `apps/web/src/client/**`.
- `apps/web/tsconfig.client.json` uses ESNext/Bundler, React's automatic JSX runtime, DOM/DOM.Iterable/ES2024 libraries, and `types: []`; browser code must not depend on ambient Node globals. It covers client `.ts` and `.tsx` files. `pnpm typecheck` checks both projects.
- The checked-in `routeTree.gen.ts` is generated by the TanStack Router Vite plugin, with its standard generated-code type-check suppression. Do not hand-edit it or copy that suppression into application code. It is explicitly excluded from Oxlint and treefmt; normal handwritten code remains strict. The plugin precedes the React plugin and automatically splits route components into browser chunks.
- Keep `skipLibCheck: true` for now. A trial without it exposed upstream declaration errors and optional-dependency references, particularly in Drizzle and oRPC; application code is still checked strictly. Do not add unused database drivers merely to silence those declarations.
- The stricter checks prompted explicit guards for database insert results and password-hash fields, validated string access to browser form fields, explicit test-fixture lookups, and typed JSON responses derived from the contracts' `PublicApiOutputs`. These changes did not relax checks in tests. The legacy `frontend/` and `demo/` configurations were not changed.

Oxlint is a workspace dependency. `pnpm lint` denies warnings and covers the new workspace, not the unported legacy trees. In addition to its default rules, `.oxlintrc.json` explicitly enables strict equality, no `var`, `prefer-const`, consistent type-only imports, no explicit `any`, and React rules for hooks, effect dependencies, and JSX keys. This is not a type-aware lint setup; TypeScript checks remain a separate command. The config explicitly ignores dependencies/generated `dist` files and the generated route tree; include it in Nix sources, because a filtered Nix source need not contain `.gitignore`. Otherwise the lint invocation can accidentally descend through pnpm's dependency symlinks and report third-party code.

### 10.2 Builds

Each deployable has a normal tsdown build script/config; web runs `tsdown && vite build` to produce its Node server and browser assets respectively. Root `pnpm build` uses pnpm recursive scripts. The shared runtime/contracts packages remain source-exported workspace dependencies bundled into their consumers; they do not need separate deployable artifacts.

Examples:

```sh
pnpm --filter @pbx/identity build
pnpm --filter @pbx/configuration build
pnpm --filter @pbx/web-client build
```

Build outputs are package-local:

- Backend: `services/<name>/dist/main.mjs`, its source map, and `dist/drizzle/`.
- Web: `apps/web/dist/main.mjs`, its source map, and `dist/public/` with Vite-hashed browser assets.

`packages/build/` contains shared tsdown configuration, not an orchestrator. It targets Node 24.11 with ESM output, fixed `.mjs` extensions, source maps, Node shims, clean output, no minification/declaration generation, and warnings treated as build failures. Services use tsdown's built-in `copy` option to carry their own `drizzle/` directory into the artifact; `vite-plugin-static-copy` and the services' Vite configs were removed.

**tsdown externalizes package dependencies by default, which is unsuitable for these dist-only deployments.** The shared config uses `deps.alwaysBundle: [/./]` and `deps.onlyImport: []` to bundle packages and reject emitted package imports while allowing Node built-ins. `onlyBundle: false` explicitly permits bundling transitive dependencies. Preserve self-contained artifacts; neither Nix installation nor the images provide runtime `node_modules`. Bundling does not replace `pnpm typecheck`.

The emitted entrypoint is now at the output root. Service migration URLs resolve `./drizzle` relative to the bundle; web resolves `./public`. Container commands, Kubernetes migration commands, and integration fixtures were updated together. Web's Vite build cleans only `dist/public`, not the tsdown server output. If changing output layout again, update every consumer and rerun the isolated-artifact integration suite.

### 10.3 Separate Nix packages/images

Each of the five backend services and web has its own adjacent `package.nix`. Shared helpers under `flake/packages/` implement the mechanics once.

| Deployable        | Application package | Image package           |
| ----------------- | ------------------- | ----------------------- |
| Identity          | `.#identity`        | `.#identity-image`      |
| PBX configuration | `.#configuration`   | `.#configuration-image` |
| Telephony         | `.#telephony`       | `.#telephony-image`     |
| Calls/media       | `.#calls-media`     | `.#calls-media-image`   |
| Billing           | `.#billing`         | `.#billing-image`       |
| Web               | `.#web`             | `.#web-image`           |

`.#pbx` still refers to the **old Rust prototype**; it is not an aggregate of these new services.

The former all-services `services/image.nix`/`pbx-image` was removed. An image contains one deployable's built application and, for a backend, its own migrations. All images run `/app/main.mjs`, use UID/GID 1000, and share a Node/CA runtime. Kubernetes migration init containers use the same entrypoint with `--migrate`. Their tags derive from the individual application's Nix output path rather than a mutable `latest` tag.

`node-workspace.nix` shares the pnpm dependency fetch/cache. It includes all workspace manifests to validate the frozen lockfile, but an individual application build includes only its own implementation plus shared packages. Another service's implementation is not bundled into it. A whole-workspace check separately runs lint/typecheck/unit tests across all sources.

The source filter explicitly includes `tsdown.config.ts`, the shared `tsconfig.base.json`, and `tsconfig.client.json` when present. An individual application's check phase always checks the root Node project and checks that application's browser config only if present; a service-only source intentionally lacks the web implementation, so it must not invoke the root two-project `pnpm typecheck` script. The whole-workspace check does invoke that script.

When adding a deployable, update the explicit member list in `node-workspace.nix`, application/image exports in `flake/platform.nix`, overlay exports, NixOS image options, k3s deployment/route list, bootstrap roles/secrets if needed, and integration fixtures. Root pnpm glob membership alone is not sufficient to update deployment packaging.

On dependency changes, update the lockfile and the fixed-output `fetchPnpmDeps` hash in `node-workspace.nix`. Code-only changes do not inherently require a new dependency hash. Use pure Nix evaluation; do not solve a missing new file by turning on impure mode. Git-backed flakes require new files to be tracked/intent-to-add.

### 10.4 Tests and what they actually prove

The integration suite currently has 10 tests, covering:

1. A built frontend serving its assets and generated OpenAPI 3.1 contract.
2. Signup/session/member workflows, assignment validation, secret access controls, tenant isolation, RabbitMQ directory projection, XML escaping, disabling propagation, stale snapshot replay, and logout revocation. Replay waits for inbox receipt, so it is not merely checking a snapshot before the replay was processed.
3. Two independent external B-legs for one session, duplicate receipt handling, 202 ingestion while the history consumer is stopped, consumer restart/recovery, unrated amounts, substring search, and keyset pagination.
4. An actual PostgreSQL permission failure when one service's role tries to read another's schema.
5. Rejection of cross-site and form-based public mutations.
6. SPA deep links without masking missing assets or API/internal routes.
7. Real-browser login errors, protected routes, navigation/reload, and logout.
8. Browser signup, member creation, extension assignment, ephemeral creation-only credentials, URL-backed history search, and member-page access control.
9. SIP.js registering and unregistering on logout against a simulated registrar in the production browser build.
10. Switching business sessions in one browser and displaying the current business's extensions.

The browser login and direct-route cases cover actual API-base-URL and deep-link failures observed during the migration. Other user-flow/security tests verify the current contract; they are not historical bug regressions.

The 12 unit tests cover password-hash behavior, CDR domain validation/B-leg retention, and XML escaping/disabled-account behavior. They are not a substitute for real calls.

Verification performed during the implementation included lint/typecheck, all five integration scenarios, pure `nix flake check`, individual application/image builds, the complete `platform` NixOS toplevel build, and a Docker smoke run of the separate web image serving OpenAPI/static assets without database credentials.

The frontend form refactor and test trim passed lint/type-checking, all 12 unit tests, all 10 current integration/browser tests, and the Nix web/workspace builds. Schemas and API actions remain in the route files; shared form/authentication helpers do not introduce a new form engine or cache password-bearing submissions. Backend, SIP protocol implementation, dependencies, and deployment code were not changed by this refactor.

Limits of that verification:

- Integration services run as Node processes from built artifacts against real Docker dependencies, not as a complete Kubernetes deployment.
- The image smoke test covers the real web image; building other images alone is not a SIP/media test.
- The existing flake FreeSWITCH VM check exercises the **legacy Rust-backed directory**, not the new Telephony service.
- New-workspace browser HTTP flows and simulated SIP-registration lifecycle tests pass. No SIPp call test, real-phone test, codec matrix, operator bootstrap/failover test, or millions-of-rows performance measurement has passed yet.
- Checks were performed on x86_64 Linux. `nix flake check` reports that aarch64 checks were omitted unless explicitly run on a suitable system.

Avoid adding tests that simply assert a literal generated deployment count or echo the configuration just written. Test observable authorization, durability/recovery, protocol behavior, money correctness, or actual deployment behavior instead.

## 11. NixOS/k3s deployment: declaration versus actual rollout

### 11.1 Native integration

`flake/nixos/default.nix` exposes `nixosConfigurations.platform` and the old `telephony` configuration. The new role is `flake/nixos/roles/platform/default.nix`.

It uses native NixOS features:

- `services.k3s.manifests.<name>.content` directly imports Nix attribute sets/lists from `k3s/`.
- `.source` includes the pinned RabbitMQ operator YAML and a **runtime** secret-manifest path.
- `services.k3s.autoDeployCharts` installs the pinned CloudNativePG chart archive with a Nix hash.
- `services.k3s.images` imports all five individual image archives through k3s's standard image management.

There is no custom JSON rendering/reconciliation systemd service, Python secret bootstrap in Nix activation, imperative kubectl deployment loop, or image-import SSH script. These were removed after the user requested idiomatic Nix. Do not reintroduce them just to work around startup ordering without investigating native behavior.

Current pinned infrastructure is declared in the files themselves: CloudNativePG chart 0.29.1, RabbitMQ cluster operator 2.23.2, and PostgreSQL image 18.3. The chart is fetched as a pinned archive rather than relying on a separate Helm network download during the build.

### 11.2 Current defaults and public routing

- k3s starts an embedded-etcd server cluster on the initial server (`clusterInit` defaults appropriately). Joining machines use standard `services.k3s.role`, `serverAddr`, and `tokenFile` options, not a parallel custom options API.
- Shared resource deployment defaults to the initial server; joining nodes still receive the images.
- Namespace is `pbx`.
- PostgreSQL and RabbitMQ instance counts default to **one** so the first VM can run the slice. Set each to three on the intended three-node deployment. Those defaults are not HA.
- PostgreSQL uses CloudNativePG, per-service managed roles/secrets, preferred pod anti-affinity, persistent storage, and synchronous-replica settings when configured with three instances.
- RabbitMQ uses the cluster operator, persistent storage, quorum queues, and continuous membership reconciliation targeting three members.
- Storage class defaults to k3s `local-path`. Replicas on distinct nodes can preserve service through some node failures, but local-path storage alone is not a replicated-volume/backup system. No backup/restore plan is configured.
- Public TCP ports are 80/443 (plus the common host's SSH configuration). CNI interfaces are trusted. Private node/control-plane firewall rules must be configured on actual hosts; they are not opened globally by a custom iptables string generator.
- App containers are non-root, read-only-rootfs, drop capabilities, and do not mount service-account tokens. SQL migrations run in init containers with the corresponding service's database secret.
- Traefik routes each implemented public API prefix to its owner and `/` to web. No `/internal` route is deliberately exposed; such a public request goes to web's not-found/static handling, not to an internal backend adapter.
- The namespace ingress NetworkPolicy permits same-namespace traffic and the required operator/Traefik sources. It is not a full egress policy or per-service zero-trust network design.

Relevant PBX options are `services.pbx.platform.images.<service>`, `deploy`, `postgresInstances`, `rabbitmqReplicas`, `storageClass`, `secretsFile`, `publicOrigin`, `sipRealm`, `sipWebSocketUrl`, and `tlsSecretName`.

Defaults are placeholder `https://pbx.local`, shared realm `pbx.local`, and WSS `wss://pbx.local:8443`. No Kamailio currently serves that WSS URL. A null TLS secret uses Traefik's default certificate; that is not automatic trusted public-certificate issuance. Browser microphone/WebRTC use requires an appropriate secure context.

**Operator/CRD readiness and AddOn convergence have not been exercised on a running cluster.** The manifest declarations can exist before operators/CRDs are ready; inspect actual k3s AddOn/operator/resource status during first boot rather than claiming success from Nix evaluation. NetworkPolicy, webhook access, actual image pulls, DNS and storage behavior need that first live validation too.

### 11.3 Credentials and environment

Never put real secrets in Nix expressions, committed YAML, this handoff, terminal transcripts, or browser storage.

The initial server expects a Kubernetes Secret manifest at `/var/lib/pbx-platform/secrets.yaml` by default. Supply it outside the Nix store; `secretsFile` can point to a secret-management runtime path. sops-nix is **not** installed/configured merely because the option supports such a path.

`pnpm --silent secrets:generate` prints a new YAML List containing:

- `pbx-internal`: the shared internal token.
- `pbx-identity-database`, `pbx-pbx-database`, `pbx-telephony-database`, `pbx-calls-media-database`, `pbx-billing-database`: role username/password and DATABASE_URL. The repeated `pbx` in the configuration service's secret name is intentional in the current naming scheme.

Generate this **once**, into a protected destination or encrypted workflow. Do not rerun it as an ordinary deployment step: it would replace credentials, not harmlessly regenerate configuration. Do not overwrite an existing secret file without a deliberate rotation plan. The RabbitMQ operator separately creates `rabbitmq-default-user`; those credentials are not generated by the script.

For a confirmed **first-time** host setup, an example that keeps secret contents out of the repository and refuses to overwrite an existing file is:

```sh
pnpm --silent secrets:generate |
  ssh root@CONFIRMED_HOST \
    'umask 077; install -d -m 0700 /var/lib/pbx-platform; set -C; cat > /var/lib/pbx-platform/secrets.yaml'
```

This is an example, not an operation that was performed. Confirm the host and authorization first, do not print the generated YAML into a transcript, and arrange a secure backup/recovery strategy for the secret material. A secret-management system is also appropriate; preserve the runtime-path interface rather than embedding plaintext secrets in Nix.

Runtime configuration:

| Variable                                      | Use                                                                                    |
| --------------------------------------------- | -------------------------------------------------------------------------------------- |
| `DATABASE_URL`                                | Per-owner Postgres credential/DSN; never given to web                                  |
| `PUBLIC_ORIGIN`                               | Exact browser origin, cookie security and mutation-Origin checks                       |
| `INTERNAL_TOKEN`                              | Private RPC/telephony adapter authentication                                           |
| `IDENTITY_URL`                                | Other services' typed authorization/assignment RPC target                              |
| `SIP_REALM`                                   | Shared realm, fixed before credentials are created                                     |
| `SIP_WS_URL`                                  | Browser-facing SIP WebSocket URL returned by bootstrap                                 |
| `AMQP_URL`                                    | Optional full broker URL, used by integration tests/local development                  |
| `AMQP_HOST`, `AMQP_USERNAME`, `AMQP_PASSWORD` | Otherwise used to build broker connection options; k3s uses operator secret references |
| `PORT`                                        | Listener port, default 3000                                                            |

The k3s ConfigMap uses internal Service DNS for Identity/RabbitMQ. Each backend gets only its own database secret; web gets no database/internal-token/broker secret. The migration init container only gets the database URL.

### 11.4 Before any real rollout

Obtain/confirm with the user:

1. SSH destination(s), actual VM resources/disks/architecture, and whether an existing stack may be interrupted.
2. Public hostname, private node addresses/interfaces, DNS/SRV ownership, TLS certificates, and SIP/media advertised addresses.
3. A protected first-time secrets installation and future backup/rotation approach.
4. Whether this is the one-node bootstrap or the three-server HA configuration.

For three nodes, add real per-host configurations with unique hostnames/node identities and appropriate private firewall rules, a securely installed join token, and a usable API endpoint/TLS SAN strategy. Embedded etcd does not automatically provide an external highly available API VIP. Restrict control-plane/etcd/kubelet/Flannel ports to intended peers; do not expose VXLAN indiscriminately to the internet.

Build-only checks:

```sh
nix build .#nixosConfigurations.platform.config.system.build.toplevel --no-link
just build-image platform
```

The first command was built successfully during this work. The second requests an OpenStack image; do not claim that image was booted just because the system closure builds.

Deployment helpers in `Justfile` use normal `nixos-rebuild-ng`:

```sh
just test-image root@CONFIRMED_HOST platform
just deploy-services root@CONFIRMED_HOST
```

`test-image` activates without making the generation the boot default; `deploy-services` switches the default `platform` configuration. Both are real remote operations, not dry runs. **Switching an existing legacy telephony VM to `platform` can stop its old Rust/FreeSWITCH services**, because the new role does not yet import a replacement SIP stack. Get confirmation and plan the transition first.

Do not turn on course customer traffic against the current development signup/API: financial onboarding, number routing, billing restrictions and required features are absent.

## 12. Local development without a VM

The integration suite is currently the most reproducible complete way to exercise the implemented HTTP/event slice. There is no new-root full development Compose stack or root development seed account.

For interactive development, prepare PostgreSQL with `scripts/bootstrap.sql` and per-role credentials, prepare RabbitMQ, set the runtime variables above, run each built service/migrations, and run the Vite development server. Do not run the privileged bootstrap repeatedly against a deployed database.

Vite proxy targets in `apps/web/vite.config.ts` expect:

- Identity on localhost:3001.
- PBX on localhost:3002.
- Telephony on localhost:3003.
- Calls/media on localhost:3004.
- Web specification/static server on localhost:3000 for `/openapi.json`.

The browser development origin is normally Vite's localhost:5173; match `PUBLIC_ORIGIN` accordingly. Start Vite with `pnpm --filter @pbx/web-client dev`. Build via each member's script, and run its `dist/main.mjs` with the corresponding port/environment. Running a backend without `--migrate` requires its migrations to have been applied already.

These steps provide UI/API development, **not SIP functionality**: a real WSS edge and negotiated media path still need implementation.

## 13. Legacy material: what to reuse, what not to trust

The remaining legacy code is useful reference, not the intended new architecture. The root README/demo guides mostly describe the older monolith and some contain stale paths. Consult the files below for algorithms/protocol handling, then port behind the new owning service/REST contracts rather than importing old DB-backed implementations.

Useful sources:

- `frontend/packages/ivr/`: genuinely pure graph schemas, graph analysis, business hours, destination encoding, XML escaping/rendering, asset/extension reference collection. It currently uses Zod 3; the new contracts use Zod 4, so test an intentional port rather than blindly changing imports.
- `frontend/packages/billing/`: pure 30/6 increments, prefix matching, proration and timezone/billing-period calculations. Intended eventual destination is a pure shared billing-core package, separate from the Billing service's I/O/state.
- `frontend/src/lib/v1/services/`: inventory of old business operations; they are coupled to a shared database and should not become an imported server-action layer in the new website.
- `frontend/src/lib/freeswitch/`: old feature XML/CDR/media integration, including a repository seam worth examining.
- `frontend/src/app/(app)/dashboard/phone/softphone.tsx`: more detailed old softphone behavior/reference.
- `demo/infra/kamailio/`, `demo/infra/rtpengine/`, `demo/infra/freeswitch/`, and SIPp/e2e scripts: actual SIP/media configuration/protocol fixtures that should inform the next milestone.
- `backend/`, `flake/nixos/roles/telephony/`, and `flake/tests/freeswitch.nix`: older Rust/NixOS directory/FreeSWITCH prototype and its VM test.

Known incompatibilities to avoid porting:

- Old tenant tables combine identity, billing and telephony state; old memberships/session tenant switching permit multiple businesses per user.
- Old realm handling is per tenant, despite globally unique usernames. A shared realm means you cannot derive tenant isolation from the SIP From domain anymore.
- The Kamailio template's comments say direct internal routing, but executable routing sends authenticated initial INVITEs through FreeSWITCH for feature handling. Follow actual control flow, not the comment; this contradicts the addendum for same-tenant direct calls.
- Old Kamailio subscriber/dispatcher views join application-owned tables. New edge lookup must use runtime-owned data/appropriate operational tables, not cross-owner joins.
- Old CDR processing discards B-legs and rates synchronously on A-leg ingestion. That misses the new per-external-leg accounting model and can couple history availability to billing.
- Old allowance/period-closure logic has concurrency risks when replicated workers operate; do not copy unlocked read-sum/write patterns.
- Old XML repository also mutates/deletes voicemail and objects. Separate runtime rendering from authoritative live mailbox commands.
- Old recording association can lose its call link if upload arrives before the CDR because it fails to retain a stable external call UUID. Upload retries can also create duplicate random objects.
- Old NixOS FreeSWITCH XML-curl still points to `http://127.0.0.1:8080/fs/xml` in the Rust backend. It does not point to the new Telephony adapter.

Replaced deployment code was deleted: `flake/frontend.nix`, `frontend/image.nix`, `frontend/deploy.sh`, its old smoke test, `k3s/frontend.yaml`, `flake/nixos/roles/web/` host-storage configuration, and the old storage VM check. The temporary custom deployment/reconciliation code and monolithic image/build runner introduced earlier in this conversation were also removed. Remaining legacy implementations should be retired as their features are ported; their existence is not a reason to reconnect the new services to their shared database.

## 14. Recommended continuation: ordered milestones with acceptance criteria

This is a recommendation, not permission to silently change the agreed architecture or deploy to an unknown VM. Keep each step runnable and synchronize NixOS/k3s configuration with application changes.

### Milestone A: boot the actual platform and prove one real call

1. Confirm the rollout inputs in section 11, create proper host configuration/secrets/TLS, and boot the one-node platform first unless the user supplies all HA hosts.
2. Observe operator/CRD/storage convergence, secret/role setup, image imports, migrations, readiness, ingress and login/member/extension creation on the actual VM. Exercise restart persistence. Fix real bootstrap problems using native NixOS/k3s facilities where possible.
3. Add Kamailio, RTPEngine, and FreeSWITCH deployment/wiring. Choose deliberately whether SIP/media workloads are host services or Kubernetes workloads; k3s HTTP Services alone do not solve public UDP, NAT/advertised addresses, RTP port ranges, registration/dialog affinity, or media-server selection.
4. Supply a runtime-owned SIP auth/directory interface suitable for Kamailio, including authenticated user-to-business attribution. Preserve independent registration/contact operational state as needed; vendor-managed tables may need vendor SQL rather than pretending they are ordinary application Drizzle entities.
5. Implement same-business short-number resolution and direct Kamailio registered-contact routing, with no FreeSWITCH feature dialplan on those calls. Bind tenant context to the authenticated identity and sanitize any externally supplied internal-routing headers.
6. Connect browser SIP.js HA1 registration over WSS and a physical client such as Linphone to the same realm. Do not add ingress-IP bypass.
7. Implement Kamailio accounting for direct calls, since FreeSWITCH does not see them. Establish stable call/session/leg correlation and durable retry/spooling on the actual producers.
8. Wire FreeSWITCH XML/CDR adapters with supported authentication and correct channel variables. Export correlation/business/external-leg/vendor attribution onto every relevant bridged leg rather than trusting a caller's arbitrary headers.

Acceptance: automated SIPp/real-protocol tests prove two tenants may each have extension 101 without cross-tenant routing; registered devices authenticate correctly; a same-tenant call reaches the other device without feature handling; browser/desk-phone audio works through the intended media path; a just-ended call appears via the public history API; restarts/retries do not lose or duplicate accounting. Do not call button rendering or an XML fetch an end-to-end call test.

### Milestone B: publish PBX configuration into runtime projections

Port pure IVR behavior and create the owning PBX tables for forwarding/ring targets, ring groups/members, IVR flows/immutable versions, schedules, DID destinations and caller blocklist. Keep customer-facing CRUD and validation in PBX; keep the hot XML path on local runtime data.

Use explicit publication/activation of an immutable validated configuration release. Draft editing can use normalized tables; a published self-contained document makes a useful rendering projection. Validate external extension/asset/number references and tenant attribution before publication. Do not include SIP secrets, mutable mailbox messages, or frozen financial permission in a general routing document.

Choose and document behavior for changes during a call. The old graph version UUIDs preserve graph identity, but old code reloads other settings mid-call; copying that behavior is not the same as a fully immutable call snapshot.

Acceptance: publish/update/replay/restart produces the intended XML and audible behavior; invalid graph references and cross-business destinations are rejected; old events cannot undo a newer activation; normal rendering does not synchronously fan out across services.

### Milestone C: numbers, purchases, billing, and financial restrictions

Implement actual owning schemas instead of adding more columns to Identity/PBX to get a shared transaction:

- Numbers: DID records, provider orders/references, pending/succeeded/failed operations, retry/idempotency state, paid service terms and delayed release.
- Billing: accounts/anchors, versioned plans/prices/rates, subscription items/effective dates, purchase operations, periods, unique usage by external source leg, transactional included-minute allocations, invoices/immutable lines, gateway payment references and attempts.
- Runtime projections: DID ownership/routing availability and current outbound policy/entitlements; history projection: rated cost/charge updates.

Use explicit operation state/idempotency for card charges and DIDWW provisioning; an external carrier/payment request cannot participate in a PostgreSQL transaction. The thin frontend must not be the orchestrator of distributed purchase steps. Do not report success/enable service before the defined payment/fulfillment conditions are met.

Important billing correctness requirements are in `doc/requirements/PROJECT.md` sections 2 and 5. In particular:

- Shared included US minutes need serialized transactional consumption, not concurrent sums from existing call logs.
- Every placed external leg is billable, including forwarding/ringing/transfer. Incoming toll-free usage is also billable under its own rules, even though it is not a placed external leg.
- Preserve source-leg economic identity across retries and transfers. Do not charge both a logical A-leg summary and its corresponding external B-leg for the same usage.
- Do not classify all `+1` destinations as US. Use the required US/non-US distinction and longest-prefix matching.
- Customer rounding is 30/6; vendor cost is based on the vendor's answered-time rules. Rates need fixed-precision arithmetic; finalized money uses integer minor units.
- Seven-day, business-timezone/weekday anchors and mid-period proration must be correct; subscription removal remains effective through the paid period.
- Period closing/invoice generation/payment retries need concurrency-safe claims and stable idempotency keys. Decide explicitly how late accounting near a period boundary is handled.
- Delinquency must block newly placed outbound legs after the required grace period and unblock within a minute of payment. Check current financial policy for each new external leg; do not freeze an old active flag into a routing release.
- Signup needs real plan/card onboarding through the course Stripe clone. Card numbers must never reach the server. Browser Stripe.js must use the course gateway, not a hardcoded real Stripe deployment.

Acceptance: replayed CDRs/payment/provider responses do not double-charge; concurrent calls do not reuse the same included allowance; invoices match exact spec cases including DST/timezones/proration; financial policy reaches runtime within required bounds; released DIDs still work until paid-through and are then released idempotently.

### Milestone D: authoritative media/voicemail and the remaining required UI

Implement deployed object storage and Calls/media tables/interfaces for mailboxes, messages, recordings, and audio assets. A minimal web message list with play/delete **is required by the spec**; transcription or a sophisticated visual voicemail product is not.

- Validate required WAV encoding (16-bit PCM, mono, 8 kHz), enforce upload limits, and track asset readiness before publishing references.
- Preserve stable call/session/leg IDs in recordings and voicemail even if the CDR has not arrived yet.
- Make uploads idempotent and producer retry/spooling durable; use explicit deletion/reconciliation semantics across metadata and object storage.
- Web commands and the exact Cisco Unity `*98` conversation must use the same authoritative message/folder state. Live save/delete must not be written into an eventually consistent XML-only projection.
- Enforce mailbox/recording authorization deliberately; having an assigned phone does not automatically settle who may read every mailbox.

Complete REST-backed UI management for every required operation, not just backend endpoints. Verify hold/transfer/DTMF, registration state, media attachment and cleanup with real SIP behavior. Address provisioning races, failed consultation/hold recovery, browser reloads, multiple devices and first-answer-wins behavior. Extend the existing Playwright coverage to the remaining required test IDs and real protocol/user flows.

### Milestone E: support, HA, recovery, and course readiness

- Support needs business-scoped tickets with opener/subject/description/status/timestamps, public create/list/close operations, and a securely authorized provider view of all open tickets. A business admin is not automatically a platform operator. Keep this minimal; there is no requirement for a full helpdesk platform.
- Scale PostgreSQL/RabbitMQ to the agreed three-node layout and actually test node loss, primary promotion, quorum availability, image scheduling and persistent recovery. Provide backup/restore, credential rotation, and projection rebuild/replay procedures.
- Add metrics/logging useful for decisions: XML latency, SIP/media failures, event backlog/freshness, CDR-to-history delay, invoice/payment outcomes, database/search timings and resource use. Avoid logging tokens/HA1/CDR secrets or making unmeasured scaling claims.
- Load-test history at millions of rows and telephony under realistic codec/media constraints; choose optimizations from evidence. Separate reporting read replicas may be useful later, but latency-sensitive authorization/routing should not accidentally read stale replicas.
- Finish provider keys/base URLs, public SRV/TLS/SRTP requirements, international routing, recording entitlements and public WAV serving.
- Submit the generated OpenAPI to the course tooling, check whether it understands creation-only SIP password responses and all required operations, and iterate on descriptions/contracts rather than assuming adaptation works.
- Update the root README and developer/deployment documentation to the new workspace, system diagram and verified operating procedures. Do not invent throughput results or team-process history.

## 15. Additional hardening and open decisions, not excuses to postpone the core call path

Prioritize actual VM/SIP behavior and course requirements. The following are real gaps, but not a request to build a generic platform before making the first call:

- Session expiry cleanup, coordinated login-abuse controls, timing differences for unknown-user login, authorization/timeouts under Identity failures, and safe origin/TLS configuration.
- Expiring/revoking a website session does not automatically unregister a browser's already authenticated SIP connection or revoke a previously disclosed HA1. Decide appropriate device/extension disable semantics rather than assuming logout revokes digest credentials.
- HA1 and event payload retention/permissions; least-privilege broker identities; retry/backoff, poison-message handling, dead-letter durability and backlog monitoring.
- Outbox/inbox/receipt retention and supported replay/rebuild tooling. Do not delete unpublished outbox records or dedupe history blindly.
- Additional call attribution/invariant checks, source authenticity, and cross-tenant session/leg constraints.
- Public API idempotency for provisioning and lost creation responses. There is intentionally no password-recovery feature, but creation-only SIP passwords have an operational lost-response/lost-password case; do not silently add a large reset system without discussing the minimum necessary behavior.
- Multiple response cookies, if ever introduced, need correct repeated Set-Cookie handling in the oRPC/Hono adapter. Current login emits one cookie; generic header iteration/set should not be assumed to preserve multiple cookies correctly.
- Future schema/event versioning, runtime publication acknowledgements, and invalid-reference cleanup when users/extensions/resources are disabled or removed.

## 16. Library/version pitfalls and extension checklist

Installed oRPC is 1.16.2, and current website examples on the internet may describe a newer API. The working code uses:

- `ContractRouterClient`, not the differently named alias shown in some newer documentation.
- Contract `.route(...)` metadata and an OpenAPI spec callback that preserves the generated operation. Replacing it with a security-only object erased operation descriptions earlier.
- `ZodToJsonSchemaConverter` from `@orpc/zod/zod4` for the new Zod 4 contracts, and `schemaConverters` in this version's generator options. Using the default Zod-3 converter produced invalid/empty schemas and broke dynamic path parameters.
- Actual installed TypeScript definitions as the version-specific authority. Avoid silencing mismatches with `any` just to imitate a newer documentation sample.

For a new feature, a practical sequence is:

1. Read the relevant requirement and this document's decision/ownership notes.
2. Identify the owning service and implement its schema/migration, state transition and observable contract.
3. Add described Zod/oRPC public inputs/outputs; expose it as REST and call that from web. Use typed internal RPC for needed control-plane calls.
4. Commit an outbox event with the authoritative change if another owner needs a projection; define the consumer schema/migration and idempotent handling.
5. Test a meaningful end-to-end/domain behavior and failure/retry case, with actual database/broker/protocol components where those are the risk.
6. Update each affected `package.nix`/tsdown/member declaration (and Vite config for browser changes), TypeScript project coverage, NixOS/k3s config, secret/bootstrap/environment references and OpenAPI descriptions as needed.
7. Run lint, typecheck, unit/integration tests, formatting and flake checks; build affected packages/images/system configurations. Distinguish a build from a boot/deployment/call test in the result.
8. Delete the now-replaced legacy path and update operating documentation when authorized. Preserve unrelated user edits and never commit real provider credentials.

Useful skills for a subsequent agent, when applicable: `tdd` for test-driven feature/protocol integration work; `improve-codebase-architecture` for a further ownership/seam review; `grill-me` only if the user asks to stress-test unresolved design decisions. The `opencode` skill is for OpenCode itself, not ordinary PBX implementation. Follow the environment's delegation rules; do not spawn implementation agents without applicable authorization.

## 17. Suggested next interaction

Ask the user for the actual VM SSH destination(s), public hostname/TLS/DNS details, private networking information, and permission/timing for replacing any old running stack. Then pursue Milestone A: prove native platform bootstrap on the VM and a real isolated same-tenant call with accounting. Keep the remaining course-feature backlog visible, but do not restart architecture design or build another deployment wrapper instead of advancing that vertical slice.

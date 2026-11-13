# PBX implementation handoff

## Start here

The root pnpm workspace is the active implementation. Read:

- `AGENTS.md` and `doc/requirements/AGENTS.md` for working rules and specification addenda.
- `doc/requirements/PROJECT.md` for authoritative product requirements and UI test IDs.
- `README.md` for workspace entry points and local commands.
- `doc/deploy/README.md` for release promotion, existing cluster access, and secrets.
- `doc/telephony/DESIGN.md` for telephony ownership, placement, verification, and remaining work.
- `doc/add-service.md` for application packaging and release-catalog registration.
- `services/billing/README.md` and `services/billing/ONBOARDING.md` for financial behavior and access.
- `services/provisioning/README.md` for number search and provider integration.
- `services/calls-media/HANDOFF.md` for call history, audio storage, recordings, and voicemail.

## Implementation state

Identity implements business/admin signup, member creation, opaque sessions, and current-user
authorization. PBX implements extensions, assignments, enabled state, creation-only SIP passwords,
and browser softphone bootstrap. The React/TanStack/Ant Design website uses their public REST interfaces.

Telephony consumes revisioned extension snapshots into its own directory. It exposes FreeSWITCH
directory XML, deduplicated CDR intake, runtime revision status, and an enabled-only SQL credential
view for Kamailio. Calls/media persists completed call legs and searchable keyset-paginated history,
and serves greeting, recording, and voicemail APIs backed by Garage object storage.
Billing implements accounts, card onboarding, invoices, exact usage rating, shared included
minutes, recurring billing, payment retries, and overdue policy. Provisioning implements number
search, provider-verified purchases, trunk assignment, order recovery, compensation, scheduled
release, and renewal reconciliation; purchases stay disabled until an inbound DIDWW trunk is
configured. Their service guides define the remaining work.

The fixed-host Kamailio workload uses the shared SIP realm, PostgreSQL-backed digest authentication,
and DB-only contact storage. Direct same-business calls select one registered contact and use
the colocated RTPEngine with matching codecs. UDP/TCP PCMU and browser-to-browser audio have real
protocol coverage, including browser hold/resume, callee hangup, and relay cleanup. FreeSWITCH's VM
test verifies dynamic directory authentication and plain PCMU RTP against the real Telephony
service. Extension forwarding, ring groups, and nested IVR menus run through FreeSWITCH in the
sip-edge pod (see the telephony design); a VM suite verifies real calls with audio. IVR greetings
are a placeholder tone. Voicemail/recording producers and their web pages, PSTN integration, number
activation, and support remain product work.

The OpenStack cluster has three k3s servers and one agent. It runs the HTTP/event slice, Garage on
dedicated disks, and the fixed-host Kamailio/RTPEngine edge. Public WSS and authenticated SIP
registration have live verification; browser audio has manual verification. Desk-phone interworking,
public hold/resume, and failover require separate verification.
Preserve existing deployed data and secrets. Confirm destructive changes and live deployment scope
with the user. The floating IP belongs to `cluster-1`; use the deployment runbook rather than
repeating first-time setup.

## Decisions to preserve

- Each user belongs to one business. Signup creates its administrator; administrators create members.
- All businesses share one immutable SIP realm and globally unique SIP usernames. Resolve short
  extension numbers inside the authenticated business. Same-business calls use Kamailio's direct
  registered-contact routing without FreeSWITCH feature dialplans.
- PBX owns credentials/configuration. Telephony owns its call-time projections. Each service owns
  its schema and migrations; external UUIDs are references. Keep cross-service reads on explicit
  interfaces and normal call-time rendering on local runtime data.
- Use standard SIP digest for browsers and desk phones. Generate a strong plaintext SIP password
  once, retain HA1, and return plaintext only in the creation response. SIP.js may receive HA1 only
  for the session user's own assigned enabled extension. Treat HA1 as a password-equivalent secret.
  Keep it out of logs, ordinary listings, browser storage, and persisted query caches.
- HTTP clients use the same opaque session through a browser HttpOnly cookie or Bearer header.
  There is no customer API-key or password-recovery product to build preemptively. Website sessions
  and SIP credentials have distinct lifetimes; website logout alone does not revoke a disclosed HA1.
- The website calls public REST, with SIP/WebRTC and browser Stripe.js as expected exceptions.
  Keep backend/database implementations out of the web package. Use the contracts in
  `packages/contracts/src/api.ts` to generate OpenAPI rather than maintaining a second API document.
- Keep ownership of current financial policy in Billing and live mailbox state in Calls/media.
  Check financial permission for every new external leg, including forwarding/ringing/transfer.
  Preserve separate billable leg identities; a logical call summary must not double-charge usage.
- Prefer integration/domain/protocol tests for observable behavior. Avoid configuration-count and
  implementation-shape assertions. Add concurrency machinery and optimization when requirements
  or reproduced failures justify them.

## Important implementation constraints

- `packages/runtime/src/messaging.ts` provides transactional outbox/inbox delivery over RabbitMQ.
  Delivery is at least once. Keep transaction boundaries, domain deduplication, and snapshot revision
  checks intact. Broker failure currently restarts broker-using processes; replay/rebuild tooling,
  retention, per-service broker identities, and backlog monitoring remain gaps.
- `extension.upserted` contains full snapshots and HA1. Superseded snapshots may be skipped safely;
  delta streams would need explicit ordering/gap handling. Broker access is security-sensitive.
- CDR attribution comes from trusted producers. Preserve B-legs and stable session/source-leg IDs.
  External legs require vendor attribution. Durable producer spooling/retry and Kamailio accounting
  must be completed before claiming durable real-call history. Existing intake tests use submitted
  CDR documents.
- Call-history responses contain legs. Pending cost/charge values are null; monetary values are
  exact decimal strings. Keep decimal arithmetic and finalized minor-unit rounding consistent with
  the billing guide and specification.
- Published feature releases should be immutable validated snapshots, with the release revision
  carried through call execution. Preserve fresh financial authorization for later external legs.
  Live voicemail save/delete goes to its authoritative owner.
- Browser bootstrap and creation-only credentials bypass persistent/query mutation caches. Clear
  session-specific Query/router caches on authentication changes. The softphone owns its transport
  independently of navigation. Transfer, DTMF, and browser/desk-phone interworking still need
  protocol coverage.
- SQL changes need checked-in generated/custom Drizzle migrations. Preserve applied migration
  history and per-owner advisory locks. Kamailio's operational schema uses its upstream SQL and
  table versions, separate from application Drizzle tables.
- Application access uses Billing's status RPC through `paidActor`/`requirePaid`. Pending accounts
  receive HTTP 402; past-due accounts retain application access. Outbound-call authorization must
  separately reject past-due accounts: Telephony's `POST /internal/calls/authorize` (internal
  token; `businessId`, `external`) answers from a revisioned Billing policy projection, and every
  new external B-leg must honor its `allowed` result. Preserve server-verified first-payment
  activation.

## Build and verification

Use package manifests and source configuration for exact versions and commands. Standard checks:

```sh
pnpm lint
pnpm typecheck
pnpm test
pnpm test:integration
pnpm test:cluster
nix fmt
nix flake check
nix build .#platform-vm --no-link -L
```

Application integration tests require Docker and Playwright Chromium. They build isolated deployment
artifacts, start real PostgreSQL/RabbitMQ, and exercise HTTP/browser flows. The browser registrar
fixture is simulated; real SIP verification belongs to the Kamailio/platform and local-cluster
tests. VM checks require KVM. Runtime evidence is x86_64; ARM evaluation alone does not establish
ARM runtime behavior.

Preserve self-contained tsdown artifacts and migration/static-asset copying. Server and browser
TypeScript environments are separate; use validation/narrowing rather than disabling checks. Nix
source filters and the release catalog have explicit membership; new workspace files must be tracked
for Git-backed flakes. Dependency changes also require the pnpm fetch hash to be updated.

## Next telephony milestone

Deploy and verify internal calls with real clients behind NAT, prove browser/desk-phone
interworking, and connect durable Kamailio accounting to public call history. Keep deployment
and HTTP/event tests passing. Test instance failure and client reconnect separately from active-call
survival.

The remaining implementation sequence and transport/codec requirements live in the telephony design.
Preserve the course backlog in the requirements rather than expanding this handoff into a duplicate
specification or deployment manual.

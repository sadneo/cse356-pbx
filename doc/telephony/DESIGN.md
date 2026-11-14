# Telephony implementation plan

## Goal and boundaries

Prove one same-business call between authenticated SIP clients, with two-way audio and a durable
call-history record. Extend that path to browser WebRTC and node-failure recovery before adding
feature routing.

- **Kamailio:** SIP authentication, registration, tenant-scoped destination lookup, direct internal
  calls, signaling affinity, and accounting for calls it handles directly.
- **FreeSWITCH:** live call and feature execution, including prompts, DTMF collection, bridging,
  recording, and voicemail, plus accounting for its call legs. Route device and carrier signaling
  through Kamailio.
- **Telephony:** consumer-owned runtime projections, request/response XML rendering, authenticated
  accounting adapters, and durable call-leg events. PBX owns customer configuration; Calls/media
  owns history and media; Billing owns financial policy and rating.
- **RTPEngine:** media anchoring and WebRTC/RTP interworking, with explicit per-call instance
  selection and public address/port configuration.

Use one shared SIP realm and globally unique SIP usernames; keep the realm fixed after issuing
credentials. Derive the business from the authenticated directory entry. Resolve short numbers
within that business. Same-business calls route directly through Kamailio without FreeSWITCH
dialplan features, as required by the
[specification addenda](../requirements/AGENTS.md).

## Existing building blocks

The SIP edge is a single k3s `hostNetwork` workload pinned to `cluster-1`, the floating-IP owner.
Its headless Service is `kamailio-1.pbx.svc.cluster.local`; pod DNS uses
`ClusterFirstWithHostNet`. The pod stays on that host after a failure. Recovery currently depends
on restoring the host; public-IP failover and redundant call processing are later milestones.

[The Kamailio image](../../flake/images/kamailio/default.nix) bakes routing and TLS configuration
into an unprivileged read-only image. [The platform module](../../flake/nixos/platform/sip-edge.nix)
sets placement, runtime addresses, resource requests/limits, Secret mounts, and host firewall ports.
UDP/TCP SIP, SIPS, and browser WSS listeners have real-protocol VM coverage. Authentication uses
Telephony's enabled-only directory view; contacts live in a separate Kamailio-owned schema.
Direct same-business calls ring every registered contact at once, each with its own RTPEngine offer
for its transport; the first to answer becomes the dialog's callee and the others are canceled.
UDP/TCP PCMU calls have real-protocol coverage. The persistent local-cluster test verifies SIP.js
clients over trusted WSS, two-way decoded audio, hold/resume, callee hangup, relay cleanup, and
certificate/database persistence across a VM restart. Browser-to-desk-phone interworking and
TLS desk-phone media remain unverified. Clients must negotiate a matching codec.

[Telephony](../../services/telephony/src/main.ts) consumes extension snapshots and exposes private
FreeSWITCH XML and CDR endpoints. Its [schema](../../services/telephony/src/schema.ts) separates
the SIP directory projection from deduplicated accounting receipts. Extend these interfaces.

Reuse the [FreeSWITCH image](../../flake/images/freeswitch/README.md) and its runtime-secret,
unprivileged execution, and writable-state conventions. Its VM suite verifies native directory
callbacks against Telephony, digest registration, and plain PCMU RTP using an authenticated test-only
echo call.

## Feature calls

Incoming DID calls, extension forwarding (always, busy, no answer), ring groups, IVR menus,
business hours, voicemail, and call recording run in a FreeSWITCH container in the sip-edge pod, listening on
`127.0.0.1:5080`.

- Kamailio's `telephony.kamailio_dial` view resolves a dialed internal number to an extension; only
  extensions have internal numbers. Kamailio sends a call to FreeSWITCH only for an incoming DID
  call, `*98`, forward-always, a business with the recording add-on, or a busy, offline, or
  unanswered (20 s) extension. Other extension calls stay direct. If FreeSWITCH does not answer
  within 2 s, a diverted call gets its original busy or offline reply.
- The DID provider sends INVITEs from `KAM_DID_IP` without authentication. Kamailio passes the
  dialed number to FreeSWITCH as `+<E.164>` with no business. Telephony resolves the number from
  its projection of Provisioning's numbers (so calls do not depend on Provisioning being up), skips
  released numbers and routes left by a previous owner, and transfers to the number's route. A
  number without a route, or one no business owns, is rejected. A caller on the business's
  blocklist (PBX's list, projected to Telephony) is rejected and recorded as `blocked`; caller IDs
  are normalized to E.164 with libphonenumber-js.
- Kamailio adds trusted `X-PBX-Business`, `X-PBX-Reason`, and (for `*98`) `X-PBX-Caller` headers.
  It trusts requests from FreeSWITCH only on its loopback listener; FreeSWITCH skips digest auth
  only for loopback.
- FreeSWITCH fetches each step's dialplan from Telephony
  ([xml.ts](../../services/telephony/src/xml.ts)). Call state lives in channel variables, so any
  Telephony replica can answer. Extension legs return through Kamailio.
- Business hours transfer to their open or closed destination by the call's time on the business's
  local clock. The time zone comes from Billing's account snapshot.
- Destinations are extension numbers, extension voicemail boxes (`vm:<number>`), or feature ids.
  PBX refuses to delete a feature while a forward, another feature, or a number route points at
  it. Forwarded and ring group legs never forward again; a diverted call without a forward target,
  or at the end of a forwarding chain, reaches the extension's voicemail. Transfer chains stop
  after 20 hops.
- FreeSWITCH plays stored audio (IVR greetings, mailbox greetings, messages) from signed Telephony
  URLs that proxy Calls/media ([media.ts](../../services/telephony/src/media.ts)). Its `http://`
  file reader can only send credentials in the URL, which FreeSWITCH logs, so each signature grants
  one file.
- `*98` runs the Unity conversation through `mod_httapi`. Each step posts to Telephony, which keeps
  conversation state in httapi params and calls Calls/media's idempotent voicemail routes
  ([voicemail.ts](../../services/telephony/src/voicemail.ts)).
- Messages and recordings are written to a spool on the SIP host (`/var/spool/pbx`). An uploader
  sidecar (Telephony's `--upload-spool` mode) delivers them to Calls/media and replays CDRs that
  `mod_json_cdr` could not post, deleting each file only once it is accepted
  ([spool.ts](../../services/telephony/src/spool.ts)). Each file name carries its upload metadata
  and must fit in 255 bytes, so recordings omit their source leg and voicemail omits its session.
- A recording business's calls pass through FreeSWITCH, which bridges back to the extension and
  records the whole call; busy and no-answer outcomes of that bridge divert like Kamailio's.
- External destinations are not implemented. When they are, pick each external leg's vendor with
  `findRoute(rateDecks, e164)` from `@pbx/contracts/routing` and export it as `pbx_vendor`; an
  `intl` route needs the international calling add-on, and a number with no route cannot be called.
  Billing rates legs with the same lookup and marks a leg sent to a different vendor unrateable, so
  a separate rule (for example, "+1 goes to the US vendor") leaves calls to Canada, Puerto Rico, or
  Jamaica unbilled.

The [feature-call VM suite](../../flake/tests/features/default.nix) places real SIPp calls through
Kamailio, FreeSWITCH, RTPEngine, Telephony, Calls/media, and Garage: a forward to a ring group, a
DID call routed to an IVR menu, busy and offline diversion, a voicemail deposit, `*98` deleting a
message, CDR delivery, and a recorded call.

## Configuration and deployment

Keep Kamailio routing logic and FreeSWITCH's static XML in Git and bake them into their Nix-built
images. Inject deployment addresses, service URLs, and secrets at runtime. FreeSWITCH uses native
`env-set` declarations with a shell entrypoint for validation, XML escaping, address defaults, and
mounted-secret loading. Image-specific runtime documentation belongs alongside the definitions in
[flake/images/](../../flake/images/README.md).

Use the Colmena-managed platform for deployment. Shared platform configuration lives in
[flake/nixos/platform/](../../flake/nixos/platform/); named cluster nodes and Colmena defaults live in
[flake/nixos/default.nix](../../flake/nixos/default.nix). Replace containers to activate baked-config
changes, with call-aware draining for processes that own live sessions.

Kamailio receives `SIP_REALM`, `PUBLIC_ORIGIN`, `KAM_SIP_IP`, `KAM_PUBLIC_IP`, `KAM_DID_IP` (the
DID provider's signaling address), and a password-free `KAM_DATABASE_URL`. Its separate
`PGPASSWORD` comes from `pbx-kamailio-database`. TLS files are mounted at `/secrets/tls/tls.crt`
and `/secrets/tls/tls.key`; `/run/kamailio` is writable ephemeral state. The image entrypoint validates configuration and uses native Kamailio environment definitions.
Keep debug/config dumps disabled because the directory contains password-equivalent HA1 values.

RTPEngine shares Kamailio's host network namespace. Its control and diagnostic listeners bind to
loopback; media binds to the selected private address and advertises the public address. The image
and [platform module](../../flake/nixos/platform/sip-edge.nix) define the UDP media range, which must
also be allowed by the cloud firewall. Pod readiness checks the SIP and media-control listeners.
Media forwarding runs in userspace with transcoding disabled.

The image's `--migrate` command initializes vendor-owned registration tables with upstream SQL under
an advisory transaction lock. Kamailio validates their table versions at startup; upgrades require
an explicit schema-upgrade procedure. Telephony applies its own Drizzle migrations and then runs
`--configure-kamailio` to grant only schema usage and SELECT on its adapter view. Kamailio receives
its own credential throughout. A missing view, grant, schema, database, or credential fails closed.

Certificate Secret contents update on disk after renewal. Restart the Kamailio deployment to load
the new certificate; automatic certificate reload remains follow-up work. The `Recreate` rollout
policy releases fixed host ports before starting a replacement and interrupts its SIP connections.

Reserve CPU and memory for SIP/media separately from HTTP workers, database maintenance, and media
conversion. Scale call-processing capacity from measured codec/recording workloads and monitor CPU
steal on shared-core VMs. Infrastructure replicas, public ingress recovery, and active-call survival
each need their own acceptance tests. Keep backup/restore drills for durable accounting and completed
media alongside replication.

## Stateless services and feature execution

Keep Telephony replicas interchangeable. Each handles short-lived requests using shared database
projections, accounting receipts, and outbox records. Keep durable business data in its owning
service's storage and make process-local caches reconstructible. Any healthy Telephony replica can
serve a FreeSWITCH callback; live conversation state belongs to the FreeSWITCH instance executing
the call. This allows Telephony replicas to scale and roll out independently of call duration.
Kamailio's SIP connections/transactions and RTPEngine's media sessions also remain instance-owned;
their replicas need explicit routing affinity, draining, and reconnect behavior.

Render FreeSWITCH directory, dialplan, and IVR menu XML from validated, versioned configuration
snapshots. Isolate rendering as pure functions of the snapshot, trusted call context, and any
required policy results. Use an XML serialization library, validate routing targets, and test
generated structure alongside real call behavior. FreeSWITCH owns menu traversal, branching, DTMF,
timers, and bridge progress through native applications.

The Unity-style voicemail conversation runs through `mod_httapi`: conversation progress travels
with each request, and Telephony answers with short documents after short-lived requests to
Calls/media. Calls/media owns shared message metadata and media so web and phone actions observe
the same state. Keep business policy and durable state in the backend.

Capture the configuration revision at call admission and carry it through later menu/configuration
lookups. Retain revisions long enough for ongoing calls to resolve them. Financial authorization
still applies to every new external leg, including legs created by forwarding, simultaneous ring,
or transfer; configuration revision pinning must preserve those fresh policy checks.

Bound backend request timeouts and define retries and failure behavior. Call admission fails closed
when required configuration or authorization is unavailable. Already fetched flows execute locally;
operations needing fresh backend data remain sensitive to backend availability. Make mutating
voicemail/media requests idempotent so retrying through another replica is safe.

Softphone call, answer, hangup, hold, transfer, and DTMF controls use the client's SIP session.
Recording can be enabled as part of call setup. Completed recordings, voicemail, and accounting
require durable delivery and retries. Keep the image's inbound event socket (ESL) on loopback for
`fs_cli`, diagnostics, and local drain hooks. Application services use domain APIs and events;
per-call execution stays inside FreeSWITCH.

## Media ownership, capacity, and transport policy

For feature calls, pair each FreeSWITCH instance with an RTPEngine on
the same node/network namespace. External endpoints exchange media with RTPEngine; FreeSWITCH uses
plain RTP on loopback. Direct internal calls use Kamailio and a selected RTPEngine while retaining
the required feature-free path. Keep FreeSWITCH SIP private and restrict it to authorized Kamailio
peers; restrict RTPEngine control to those peers as well.

Assign stable explicit RTPEngine set IDs independent of inventory ordering. Save the selected set in
transaction state for setup/replies/failures and in dialog routing metadata for later requests,
including both Record-Route headers when double record-routing. Feature calls use the RTPEngine
paired with their FreeSWITCH owner on every leg. Apply SDP updates on provisional/final answers and
re-INVITEs, and clean up sessions on cancellation, failure, timeout, and hangup.

Use plain RTP for UDP phones/carriers, SDES-SRTP for TLS desk phones, and ICE plus DTLS-SRTP for WSS
browsers. Select outbound SDP policy from each registered contact's transport. When forking to mixed
devices, process RTPEngine offers per branch with branch-specific identifiers and match answers to
that branch. Test early media and losing-branch cleanup alongside the winning dialog.

Prove every ordered codec pair among PCMU, PCMA, G.729, G.723.1, and Opus with two-way audio and
RFC 4733 DTMF. Verify the actual translators in the built images against negotiated codecs and
received audio. Direct internal calls need an independently verified RTPEngine translation path
for every pair because FreeSWITCH is outside that path. Evaluate normalization of G.723.1 to PCMU
toward FreeSWITCH, then measure any additional transcoding needed on the other leg. Pre-encode system
prompts where supported and cache converted customer greetings to reduce per-call work.

Evaluate RTPEngine kernel forwarding on the deployed NixOS kernel. Package the daemon and matching
kernel module together, verify packets actually use the kernel path, and measure userspace fallback
and transcoding separately. Size RTP ranges, UDP buffers, file descriptors, and connection tracking
from load tests; any RTP conntrack bypass must preserve the chosen cloud/NAT and host firewall path.

## 1. Establish placement, discovery, and access

- Keep SIP/media processes on explicitly selected fixed hosts using k3s `hostNetwork` workloads.
  Preserve the existing FreeSWITCH image. Allocate resource budgets before adding media processing.
- Use headless per-instance Services for private discovery. Keep the selected process's signaling
  and media addresses attached to each call; DNS discovery supplies new-call destinations.
- Give Kamailio's dispatcher each FreeSWITCH instance as a separate SIP destination. Select an
  available instance for the initial feature call and preserve routing to that instance throughout
  the dialog. Refresh dispatcher destinations as endpoints change and probe their health. A headless
  Service can expose individual endpoints; discovery still needs a defined refresh mechanism.
- Use ordinary Kubernetes Services for FreeSWITCH-to-Telephony HTTP callbacks. Verify Service routing,
  pod DNS, firewall and NetworkPolicy access separately from public SIP/RTP reachability.
- Configure private control ports, public SIP/WSS listeners, advertised addresses, TLS certificates,
  and RTP ranges. Plan public entry-point failover using a mechanism supported by OpenStack;
  the floating IP attached to one node needs a failover mechanism of its own.

Acceptance: SIP hosts and application pods resolve and reach their intended peers; private adapters
remain restricted. DNS discovery, endpoint health, and public failover each have explicit owners.

## 2. Add authentication and shared registration storage

- Telephony exposes `telephony.kamailio_subscriber` with username, HA1, business ID, extension ID,
  and short number for enabled extensions. Kamailio has SELECT on this view and owns its separate
  operational `kamailio` schema. The view casts fields to `varchar` for the native digest module.
  Extend the view deliberately for tenant-scoped number lookup.
  Treat HA1 as a password-equivalent secret: deliver it only to authorized SIP adapters and the
  user's softphone bootstrap. Keep credentials out of logs and the Nix store.
- Use Kamailio's upstream operational location tables and version checks, separate from Drizzle's
  projection schema. Scope write privileges to the operational schema.
- Shared PostgreSQL registration storage uses `usrloc db_mode=3` (DB-only).
  This shares contact lookup across instances using the existing HA database, at the cost of SQL work
  on the registration/lookup path. Test database promotion and connection recovery.
- Keep `dmq_usrloc` as an alternative for replicated in-memory contacts when measurements justify
  the synchronization/recovery complexity. Cached database modes alone do not synchronize peers.
  Credential/configuration lookup and contact replication are separate concerns.
- REGISTER and initial INVITE use digest authentication bound to the shared realm and authenticated
  identity. REGISTER binds both From and To usernames. Disabled extensions disappear from the auth
  view. Strip caller-supplied `X-PBX-*` context; derive business/extension attribution from the view.
  New calls resolve destinations through the same enabled-only view.
- Randomize registration refresh times to spread bursts and configure transport-appropriate NAT
  keepalives. Measure registration and lookup latency under load and database promotion. Distinguish
  registration persistence across a restart from peer synchronization and live connection ownership.

Acceptance: multiple devices register per extension; invalid credentials and disabled extensions
fail closed. A registration accepted by one instance can be located through another.

The single-instance protocol suite covers multiple contacts, invalid credentials, identity mismatch,
disable propagation, restricted SQL grants, and retained contact rows across process replacement.
REGISTER uses SIP transactions to absorb UDP retransmissions and cache final replies. Database
query retries are disabled because a timed-out write may already have committed. Delayed-write
tests verify a single insert attempt during retransmission and after a query timeout.
Stored contacts persist independently of live TCP/TLS/WSS connections; clients reconnect after owner
replacement. Multi-instance lookup and database promotion still need their own tests.

### Registration verification

```sh
nix build .#checks.x86_64-linux.kamailio-vm --no-link -L
nix build .#platform-vm --no-link -L
```

The first test uses remote SIPp clients against the unprivileged image and PostgreSQL. The platform
test creates an extension through public HTTP, waits for its event-driven runtime projection, and
registers with the returned SIP credentials. It then disables the extension and checks rejection.
Both suites check SIP listeners and WSS handshakes. The Kamailio suite also exercises direct UDP
calls and RTP. Browser registration using SIP.js HA1, public NAT traversal, codec interoperability,
and failover remain separate acceptance work.

## 3. Prove direct internal calls

- Resolve `(authenticated business, dialed extension number)` to the globally unique destination
  SIP username, then route to registered contacts.
- Preserve transaction/dialog routing and the receiving node's identity. Forward requests to the
  node owning an established TCP/TLS/WSS connection when necessary.
- Anchor media through the selected RTPEngine and verify NAT traversal and audio in both directions.
  Add browser SIP.js HA1 authentication over WSS and WebRTC media after the basic SIP-client path works.

Acceptance: two businesses can both have extension `101`; calls reach only the caller's business.
Protocol tests cover answer, reject, cancel, and hangup. A browser and a desk client exchange audio.

The first call path admits UDP clients. SDP offers and answers anchor plain
RTP through the local relay, using the signaling peer's address for NAT traversal. Dialog requests
are bound to the admitted peers' source addresses and ports; re-INVITE, hold, transfer, and browser
media remain follow-up work. Process replacement interrupts active calls.

The [Kamailio VM suite](../../flake/tests/kamailio/default.nix) checks tenant-local calls, busy
rejection, cancellation, hangup, unknown/offline/disabled destinations, identity spoofing, forged
hangups, and relay failure. A PCMU pattern and echo endpoint verify media in both directions.
Blocking the relay's media ports must produce SIPp's RTP-specific failure; completed and failed
calls leave no relay sessions. Calls that pass through FreeSWITCH reach call history through
`mod_json_cdr`; direct calls still need Kamailio accounting.

## 4. Connect FreeSWITCH and durable accounting

- FreeSWITCH callbacks (XML, httapi, CDRs) use HTTP Basic authentication with the shared internal
  secret. Render feature execution from versioned snapshots and fail closed on unknown feature
  routes.
- Add Kamailio accounting ingestion for direct calls alongside the FreeSWITCH CDR adapter. Assign
  stable session and source-leg identities and trusted business attribution at call creation.
- Persist/spool records at producers and retry delivery. Acknowledge ingestion after the receipt and
  outbox event commit; retain deduplication by source and source-leg ID.
- Carry business, session, direction, destination, and external-leg/vendor attribution across bridges.
  Define producer ownership so logical summaries and external legs do not double-count usage.
- Publish validated PBX feature snapshots for Telephony's XML renderer and FreeSWITCH's local
  IVR/ring-group execution. Resolve trusted business and configuration identity at call admission
  and preserve it across callbacks and bridges.

Acceptance: completed direct calls appear through the history API; failed calls have the correct
outcome. Duplicate delivery and producer/consumer restarts produce one stored record per source leg.
FreeSWITCH callbacks work through the deployed private interface.

## 5. Verify failure behavior and roll out

- Scale FreeSWITCH as independent call-processing instances. Each owns its live channels and local
  runtime databases; customer configuration comes from shared application data. Use shared durable
  storage for completed media where required. Replica capacity and new-call failover do not migrate
  an active call from a failed FreeSWITCH instance.
- Drain a FreeSWITCH instance from Kamailio's new-call selection while keeping existing dialogs
  reachable. Wait for active calls before replacement, with an explicit maximum drain time and
  policy for remaining calls. Spread replicas across nodes and use disruption budgets for planned
  Kubernetes maintenance; verify application draining separately.
- Roll Telephony by withdrawing request readiness and allowing in-flight requests to finish.
  Subsequent callbacks can reach another replica. Keep broker consumers restartable through durable
  delivery and idempotent database transactions. Verify that ongoing FreeSWITCH menu execution
  survives Telephony replacement, and test separately the operations that require fresh HTTP data.
- Test loss of a Kamailio node, FreeSWITCH instance, PostgreSQL primary, Telephony replica, and
  RTPEngine separately. Record the effects on new calls, registrations, existing dialogs, and audio.
- Shared contacts cannot transfer live TCP/TLS/WSS connections. Verify client reconnect and
  re-registration after owner loss. Treat active-call/media survival as a separate acceptance target.
- Add real-protocol SIPp coverage for tenant isolation, registration across peers, and accounting
  retries. Add feature-call tests for generated XML, menu traversal, DTMF, timeout/invalid-input
  behavior, configuration revision consistency, and backend timeouts/restarts. Keep application
  integration tests and targeted deployment tests alongside them.
- Promote digest-pinned images and deploy incrementally, checking application rollouts as well as
  node readiness. Preserve healthy instances until replacements can accept traffic.

Acceptance: one real internal call completes with two-way audio and a history record, followed by
documented, tested recovery after a node failure. Feature routing can build on this verified path.

## References

- [Kamailio usrloc database modes](https://www.kamailio.org/docs/modules/stable/modules/usrloc.html#usrloc.p.db_mode)
- [DMQ contact replication](https://www.kamailio.org/docs/modules/stable/modules/dmq_usrloc.html)
- [Kamailio dispatcher](https://www.kamailio.org/docs/modules/stable/modules/dispatcher.html)
- [Kubernetes headless Services](https://kubernetes.io/docs/concepts/services-networking/service/#headless-services)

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

[Telephony](../../services/telephony/src/main.ts) consumes extension snapshots and exposes private
FreeSWITCH XML and CDR endpoints. Its [schema](../../services/telephony/src/schema.ts) separates
the SIP directory projection from deduplicated accounting receipts. Extend these interfaces.

Reuse the [FreeSWITCH image](../../flake/images/freeswitch/README.md) and its runtime-secret,
unprivileged execution, and writable-state conventions. XML directory generation exists;
feature orchestration and real SIP/media integration require implementation and protocol tests.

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

Use small local scripts where the required conversation needs custom behavior, especially the
Unity-style voicemail menus. Scripts keep conversation progress on FreeSWITCH and use short-lived
HTTP requests for backend operations. Calls/media owns shared message metadata and media so web and
phone actions observe the same state. Keep business policy and durable state in the backend.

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

Proposed starting topology: pair each feature-processing FreeSWITCH instance with an RTPEngine on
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

- Confirm placement before writing deployment configuration. Proposed starting point: node-networked
  SIP/media processes, using NixOS-managed services/containers or Kubernetes `hostNetwork` workloads.
  Preserve the existing FreeSWITCH image. Select nodes and resource budgets explicitly.
- Generate private per-instance names and addresses from the Nix node inventory, for example
  `kamailio-1.sip.internal`, `freeswitch-1.sip.internal`, and `rtpengine-1.sip.internal`. Use instance
  identity for DMQ peers, connection ownership, and media selection.
- Give Kamailio's dispatcher each FreeSWITCH instance as a separate SIP destination. Select an
  available instance for the initial feature call and preserve routing to that instance throughout
  the dialog. Refresh dispatcher destinations as endpoints change and probe their health. A headless
  Service can expose individual endpoints; discovery still needs a defined refresh mechanism.
- For pod-networked FreeSWITCH replicas, a StatefulSet with a headless Service is an option for stable
  per-instance names. A normal load-balanced Service suits outbound FreeSWITCH-to-Telephony HTTP
  requests, with each request handled by any healthy replica. Keep SIP dialog and RTP routing tied
  to the chosen media instance, including its advertised addresses.
- For host-managed processes, expose suitable internal interfaces through selectorless Kubernetes
  Services and EndpointSlices pointing at private host addresses. Use headless/per-instance records
  where callers must select a specific process. Define endpoint health/removal behavior.
- Forward `cluster.local` queries from SIP hosts to CoreDNS so they can resolve
  `postgres-rw.pbx.svc.cluster.local` and `telephony.pbx.svc.cluster.local`. Verify Service routing,
  firewall and NetworkPolicy access; separate VMs need explicit network reachability. Keep upstream
  DNS forwarding free of resolver loops.
- Configure private control ports, public SIP/WSS listeners, advertised addresses, TLS certificates,
  and RTP ranges. Plan public entry-point failover using a mechanism supported by OpenStack;
  the floating IP attached to one node needs a failover mechanism of its own.

Acceptance: SIP hosts and application pods resolve and reach their intended peers; private adapters
remain restricted. DNS discovery, endpoint health, and public failover each have explicit owners.

## 2. Add authentication and shared registration storage

- Expose the Telephony directory through restricted SQL views/queries for authentication and
  tenant-scoped number lookup. Give Kamailio its own credential with narrowly scoped grants.
  Treat HA1 as a password-equivalent secret: deliver it only to authorized SIP adapters and the
  user's softphone bootstrap. Keep credentials out of logs and the Nix store.
- Provision Kamailio's operational location tables with its supported SQL schema/versioning,
  separate from the application projection. Scope write privileges to those tables.
- Proposed starting point: shared PostgreSQL registration storage using `usrloc db_mode=3` (DB-only).
  This shares contact lookup across instances using the existing HA database, at the cost of SQL work
  on the registration/lookup path. Test database promotion and connection recovery.
- Keep `dmq_usrloc` as an alternative for replicated in-memory contacts when measurements justify
  the synchronization/recovery complexity. Cached database modes alone do not synchronize peers.
  Credential/configuration lookup and contact replication are separate concerns.
- Authenticate REGISTER and initial calls, bind the asserted SIP identity to the authenticated user,
  and enforce enabled status. Strip caller-supplied internal tenant/routing headers and derive trusted
  context at the edge. Restrict any DMQ listener to authorized peers.
- Randomize registration refresh times to spread bursts and configure transport-appropriate NAT
  keepalives. Measure registration and lookup latency under load and database promotion. Distinguish
  registration persistence across a restart from peer synchronization and live connection ownership.

Acceptance: multiple devices register per extension; invalid credentials and disabled extensions
fail closed. A registration accepted by one instance can be located through another.

## 3. Prove direct internal calls

- Resolve `(authenticated business, dialed extension number)` to the globally unique destination
  SIP username, then route to registered contacts.
- Preserve transaction/dialog routing and the receiving node's identity. Forward requests to the
  node owning an established TCP/TLS/WSS connection when necessary.
- Anchor media through the selected RTPEngine and verify NAT traversal and audio in both directions.
  Add browser SIP.js HA1 authentication over WSS and WebRTC media after the basic SIP-client path works.

Acceptance: two businesses can both have extension `101`; calls reach only the caller's business.
Protocol tests cover answer, reject, cancel, and hangup. A browser and a desk client exchange audio.

## 4. Connect FreeSWITCH and durable accounting

- Wire FreeSWITCH XML callbacks to Telephony with authentication compatible with the adapter.
  Define the callback bindings needed for directory, dialplan, and IVR menu configuration. Render
  feature execution from versioned snapshots and fail closed on unknown feature routes. The image's
  `mod_cdr_csv` output needs a durable delivery path to the CDR adapter; an alternative HTTP CDR
  producer must provide equivalent spooling and retries.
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
- [Kubernetes Services without selectors](https://kubernetes.io/docs/concepts/services-networking/service/#services-without-selectors)
- [Kamailio dispatcher](https://www.kamailio.org/docs/modules/stable/modules/dispatcher.html)
- [Kubernetes headless Services](https://kubernetes.io/docs/concepts/services-networking/service/#headless-services)

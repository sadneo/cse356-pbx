# CSE 356 Virtual PBX

A hosted, multi-tenant PBX for small businesses. Businesses sign up on the website, pay by card, buy
phone numbers, and configure extensions, forwarding, ring groups, IVR menus, business hours,
voicemail, and call recording. Their desk phones and the browser softphone register with our SIP
edge, and calls to and from the public telephone network go through the course's DID provider and
PSTN vendors. [The course specification](../requirements/PROJECT.md) defines the required behavior.

This README covers the overview, running the system, design decisions, and a developer guide.
Two companion documents cover the rest:

- [SCALING.md](SCALING.md): how the system responded to load, with evidence.
- [TEAM.md](TEAM.md): goals, milestones, and individual contributions.

## 1. Project overview

### Components

| Component               | Technology                                    | Role                                                                                          |
| ----------------------- | --------------------------------------------- | --------------------------------------------------------------------------------------------- |
| SIP edge                | Kamailio 6.1, keepalived                      | Registration, digest auth, routing, direct extension-to-extension calls, PSTN vendor routing  |
| Media relay             | RTPEngine (one per node)                      | Relays and transcodes RTP; bridges WebRTC (DTLS-SRTP) and SDES-SRTP to plain RTP              |
| Feature calls           | FreeSWITCH (3 instances)                      | IVR, voicemail, ring groups, forwarding, recording, outbound PSTN bridge                      |
| `apps/web`              | React, TanStack, Ant Design                   | Website, SIP.js softphone, operator console; serves `/openapi.json`                           |
| `services/identity`     | Node.js, Hono, oRPC                           | Businesses, users, sessions, support tickets                                                  |
| `services/pbx`          | Node.js                                       | Extensions, call features, number routes, blocklists, SIP credentials                         |
| `services/telephony`    | Node.js                                       | Call-time projections, FreeSWITCH XML, call authorization, call-leg accounting, spool uploads |
| `services/calls-media`  | Node.js                                       | Call history and search, recordings, voicemail, greetings                                     |
| `services/billing`      | Node.js                                       | Prices, rating, subscriptions, invoices, prepaid credit, Stripe calls                         |
| `services/provisioning` | Node.js                                       | Number search, purchase, renewal, and release at the DID provider                             |
| PostgreSQL              | CloudNativePG, 3 instances                    | One database, one schema and role per service; Kamailio's tables                              |
| RabbitMQ                | RabbitMQ cluster operator                     | Events between services (transactional outbox and inbox)                                      |
| Garage                  | S3-compatible object storage                  | Recordings, voicemail, greetings                                                              |
| Monitoring              | VictoriaMetrics, Grafana, VictoriaLogs, Homer | Metrics, logs, SIP and RTCP capture                                                           |

Everything runs on seven OpenStack VMs (four with 8 vCPUs, three with 16) as one k3s cluster whose
nodes are configured with NixOS. [doc/deploy](../deploy/README.md) lists the nodes and their roles.

### How the parts interact

```mermaid
flowchart LR
  subgraph Course services
    DID[DID provider]
    VEND[US / intl PSTN vendors]
    STRIPE[Payment gateway]
  end
  PHONE[Desk phones<br>UDP / TLS] -->|SIP| KAM
  BROWSER[Browser] -->|HTTPS| WEB[Website + API gateway]
  BROWSER -->|SIP over WSS| KAM
  BROWSER -->|"Stripe.js card entry"| STRIPE
  DID -->|incoming INVITE| KAM
  KAM[Kamailio x2<br>shared virtual IP] -->|offer / answer| RTP[RTPEngine<br>every node]
  KAM -->|feature calls| FS[FreeSWITCH x3]
  KAM -->|outbound| VEND
  FS -->|dialplan XML, authorization| TEL[Telephony]
  FS -->|spooled CDRs, recordings, voicemail| TEL
  WEB --> ID[Identity] & PBX[PBX] & CM["Calls/media"] & BILL[Billing] & PROV[Provisioning]
  PBX -.->|"config snapshots"| MQ[(RabbitMQ)]
  BILL -.->|"account status"| MQ
  PROV -.->|"number routes"| MQ
  MQ -.-> TEL
  TEL -.->|"call.leg.ended"| MQ
  MQ -.->|"legs"| CM & BILL
  BILL -->|charges| STRIPE
  PROV -->|orders, trunks| DID
  CM --> S3[(Garage)]
```

- **Registration and internal calls.** Phones find the edge through the `_sip._udp` and `_sips._tcp`
  SRV records and register with digest auth. Kamailio checks credentials against a projection of
  PBX's extensions. A call between two extensions of the same business goes Kamailio -> RTPEngine
  -> callee; FreeSWITCH is not involved.
- **Feature and PSTN calls.** Calls to a DID number, to a ring group or IVR, to voicemail, or out to
  the PSTN go to FreeSWITCH. FreeSWITCH fetches its dialplan from Telephony, which renders it from
  local projections of PBX, Provisioning, and Billing data, so calls keep working while those
  services are down. Outbound calls leave through Kamailio to the vendor chosen by destination.
- **Accounting.** Kamailio and FreeSWITCH each report the legs they carried. Telephony turns them into
  `call.leg.ended` events; Calls/media builds call history from them, and Billing rates the
  chargeable ones and deducts prepaid credit or adds usage to the next invoice.
- **Website and API.** The website uses the same public HTTP API as customers' tools, under
  `/api/v1`. Billing is the only service that calls the payment gateway; card numbers go from the
  browser to the gateway through Stripe.js and never reach our servers.

[doc/user-flows.md](../user-flows.md) traces which services each user action touches.

## 2. Running the system

### Dependencies

- [Nix](https://nixos.org/download) with flakes enabled. `nix develop` (or `direnv allow`) provides
  Node.js, pnpm, just, colmena, kubectl, and the other tools.
- Docker or rootless Podman with Compose, for local development and integration tests.
- KVM on x86_64 Linux for the NixOS VM tests in `nix flake check`.
- For production: SSH access to the cluster nodes and `gh` authenticated against the repository.

### Configuration

Copy `.env.example` to `.env` and fill in the payment gateway keys and DID provider key, then reload
direnv. `.env.example` documents each variable. Production secrets are Kubernetes Secrets created
by `pnpm secrets:generate` (see [First-time secrets](../deploy/README.md#first-time-secrets-only));
they never enter Git or the Nix store.

### Local development

```sh
pnpm install --frozen-lockfile
pnpm docker          # start all services with hot reload, plus PostgreSQL, RabbitMQ, Garage
pnpm docker:logs     # follow logs
pnpm docker:down     # stop
pnpm docker:reset    # stop and delete volumes
```

The website is at `http://localhost:5173`. Compose has no SIP edge; real calls need the VM tests or a
deployed cluster.

### Build, deploy, and operate

CI builds every image with Nix on each push to `main` and publishes them to GHCR. A release is
promoted and deployed with:

```sh
just promote <commit-sha>       # pin the release in flake/release.json, then commit it
just deploy-services '@cluster' # activate every node with Colmena
```

[doc/deploy/README.md](../deploy/README.md) covers node setup, rolling deploys, ingress, DNS,
monitoring, Garage, SIP activation, and troubleshooting. [doc/staging.md](../staging.md) brings up a
staging cluster, and [doc/ci-runner.md](../ci-runner.md) maintains the self-hosted CI runner.

### Cloud assumptions

- OpenStack VMs on the course cloud with floating IPs; the default security group allows all
  node-to-node traffic. Media nodes each need their own floating IP because RTPEngine advertises it.
- Cinder volumes for PostgreSQL, RabbitMQ, Garage, and Homer data.
- The course DID provider, PSTN vendors, and payment gateway, with funded balances.

## 3. Scaling and load handling

See [SCALING.md](SCALING.md).

## 4. Design decisions

- **Proxy, media, and feature servers are separate (Kamailio + RTPEngine + FreeSWITCH).** Kamailio
  replicates registrations across nodes with DMQ, RTPEngine converts WebRTC to RTP and transcodes
  codecs FreeSWITCH handles poorly (G.723.1, G.729, Opus), and media scales separately from call
  logic. Internal calls skip FreeSWITCH entirely. The layout follows Kazoo's, and FreeSWITCH could be
  swapped for Asterisk.
- **One service per domain, each owning its schema.** Each service owns its tables, migrations, and
  database role; others hold its IDs only as references. The main reason was letting each team
  member own a service with few merge conflicts. The second was fault isolation: Telephony and
  Calls/media keep local projections of the data they need, so calls continue while PBX,
  Provisioning, or Billing are down.
- **Events through a transactional outbox and inbox on RabbitMQ.** A service writes events in the
  same transaction as its data, and a publisher sends them at least once
  ([messaging.ts](../../packages/runtime/src/messaging.ts)). Consumers deduplicate by event ID or by
  their own unique keys and ignore snapshots older than the revision they hold. High-volume call-leg
  events are published and consumed in batches of up to 100.
- **Nix, NixOS, and k3s.** Nix builds every image and node configuration reproducibly, so a passing
  `nix flake check` (including VM tests of real SIP) is strong evidence the same build works in
  production. k3s gives replicas, scheduling, service discovery, and rolling deploys across nodes,
  which we wanted from the start for availability and load spreading.
- **Highly available SIP edge.** Two Kamailio nodes share a virtual IP through keepalived. Both
  replicate registrations and store dialogs in PostgreSQL, so the surviving node can continue calls
  the other set up. RTPEngine runs on every node; Kamailio picks one per call by a weighted hash of
  the Call-ID. FreeSWITCH runs as three instances; each new feature call goes to the one with the
  fewest calls, and an instance being replaced drains its calls first.
- **Shared SIP realm.** All businesses share one realm with globally unique SIP usernames; short
  extension numbers resolve inside the caller's business
  ([addenda](../requirements/AGENTS.md)). PBX stores only the HA1 digest and returns the plaintext
  SIP password once, when the extension is created.
- **Money.** Billing owns all prices and is the only service that talks to the payment gateway.
  Amounts are exact decimals (big.js); a lint rule forbids float conversions in billing code. Every
  external leg, including forwarded, simultaneous-ring, and transferred legs, is authorized and
  charged separately, in 30/6 increments by longest matching prefix. Usage started as post-paid
  invoicing, as the specification describes. We added prepaid usage credit when traffic ramped up
  faster than our bank balance could cover a week of vendor costs before customers paid.
- **Payments.** Cards are saved with SetupIntents and charged with idempotent PaymentIntents. Failed
  charges retry with backoff; an account unpaid 24 hours after its period ends is marked past due and
  outgoing calls are blocked until a new card pays the overdue invoices.
- **Storage.** PostgreSQL holds all relational data. Recordings, voicemail, and greetings go to
  Garage. FreeSWITCH writes them to a local spool first, and an uploader on each node sends them on,
  so a storage outage delays media instead of losing it. Recordings are stored as Opus and served as
  WAV, and expire after 7 days.
- **API and authentication.** The public API is defined once as oRPC contracts in
  [packages/contracts](../../packages/contracts/src/api.ts), which generate both the server routes
  and the OpenAPI 3.1 document. Browsers and API clients use the same opaque session, as an HttpOnly
  cookie or a Bearer token. Services cache successful session and payment-status checks for 10
  seconds.

The [telephony design](../telephony/DESIGN.md) and the
[billing](../../services/billing/README.md), [provisioning](../../services/provisioning/README.md),
and [calls/media](../../services/calls-media/README.md) guides go into more detail.

## 5. Developer guide

### Repository structure

| Path                    | Contents                                                                 |
| ----------------------- | ------------------------------------------------------------------------ |
| `apps/web/`             | Website, softphone, operator console, OpenAPI generation                 |
| `services/<name>/`      | One deployable service each: `src/`, `drizzle/` migrations, `test/`      |
| `services/catalog.json` | The list of deployable services                                          |
| `packages/contracts/`   | Public and internal API contracts, event schemas                         |
| `packages/runtime/`     | Shared HTTP, authentication, database, and messaging helpers             |
| `flake/images/`         | Container images, including Kamailio, RTPEngine, and FreeSWITCH          |
| `flake/packages/`       | Patched and custom builds (FreeSWITCH, RTPEngine, Kamailio, Helm charts) |
| `flake/nixos/`          | Node configurations and the Kubernetes platform (`platform/`)            |
| `flake/tests/`          | NixOS VM tests: SIP, SIPp scenarios, features, Kamailio, FreeSWITCH      |
| `test/`                 | Application integration tests                                            |
| `ci/`, `.github/`       | CI workflow and scripts                                                  |
| `doc/`                  | Design, deployment, and operations guides                                |

### Adding or changing a feature

1. Change the contract in `packages/contracts` first; the server, website, and OpenAPI document all
   follow from it.
2. Implement it in the owning service. A service never reads another service's tables; use an
   internal RPC or consume its events.
3. For schema changes, run `pnpm db:generate` and commit the migration. Never edit an applied one.
4. If call handling changes, update Telephony's projection and the FreeSWITCH XML or Kamailio route,
   and add a VM test under `flake/tests/`.
5. A new deployable follows [doc/add-service.md](../add-service.md).

Nix sees only files tracked by Git, so `git add` new files before `nix flake check`. Dependency
changes also need the pnpm fetch hash updated.

### Running tests

```sh
pnpm lint
pnpm typecheck
pnpm test                               # unit tests (fast-check properties where possible)
pnpm exec playwright install chromium
pnpm test:integration                   # services + browser against disposable containers
nix fmt
nix flake check                         # builds everything, runs NixOS VM tests (KVM, x86_64)
```

Integration tests use fake payment and DID providers and a simulated browser registrar. Real SIP,
codec, and media coverage comes from the VM tests. Run only one VM test build at a time; several
in parallel can exhaust memory.

### Debugging common problems

| Symptom                         | Where to look                                                                                      |
| ------------------------------- | -------------------------------------------------------------------------------------------------- |
| Calls fail or have no audio     | Homer (`just homer`) for the SIP ladder by Call-ID; RTPEngine "Final packet stats" in VictoriaLogs |
| Many calls fail at once         | Per-node CPU (`kubectl top nodes`); Kamailio logs for "timeout waiting reply ... from RTPEngine"   |
| Call history or charges lag     | RabbitMQ queue depths (`calls_media.legs`, `billing.legs`); unpublished `telephony.outbox` rows    |
| Recordings or voicemail missing | Spool counts on FreeSWITCH nodes; Garage readiness and memory pressure                             |
| API errors (500/503)            | Pod restarts and OOM kills; long transactions in `cnpg_backends_max_tx_duration_seconds`           |
| Outbound calls fail             | Vendor balance (402); CoreDNS logs for resolution timeouts                                         |

[doc/deploy/README.md](../deploy/README.md#verify-and-troubleshoot) has the commands.

### Known issues and future improvements

- Calls bridged through FreeSWITCH are transcoded twice (phone codec -> G.711 -> phone codec),
  because FreeSWITCH legs are restricted to G.711. Passing the phone's codec through would halve
  that RTPEngine work.
- FreeSWITCH spends about 60% of its CPU in the kernel relaying media. Keeping it out of the media
  path for plain bridges would free most of that.
- The Calls/media process grows about 25 MB/h under load and restarts every 9-10 hours; the cause
  is not yet found.
- Services keep pooled connections to a failed Postgres primary until the kernel times them out
  (~15.5 min), so a 20 s failover stalls calls for ~16 minutes.
- Calls through FreeSWITCH take ~100-260 ms longer to start ringing than direct calls, mostly in
  dialplan requests to Telephony.
- After a storage outage, recordings drain only about twice as fast as they arrive.
- Billing rates legs one transaction per leg after each batch; rating inside the batch would raise
  throughput per replica.
- The services do not log HTTP requests, which makes some API failures hard to attribute.

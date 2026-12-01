# CSE 356 Virtual PBX

A multi-tenant PBX built as a pnpm workspace with Hono/oRPC services, a React/TanStack website,
PostgreSQL, RabbitMQ, and Nix-built images deployed through NixOS/k3s.

Businesses sign up, pay by card, buy phone numbers, and configure extensions, forwarding, ring
groups, IVR menus, business hours, voicemail, and call recording. Kamailio and RTPEngine carry
internal SIP and browser calls; FreeSWITCH runs feature calls and bridges outbound PSTN calls.
[The course specification](doc/requirements/PROJECT.md) defines the required behavior, and
[the user flows](doc/user-flows.md) show which services each action touches.

## Local development

Enter `nix develop`, copy `.env.example` to `.env`, and fill in the payment gateway keys and DID
provider key. Reload direnv after editing `.env`.

```sh
pnpm install --frozen-lockfile
pnpm docker
```

Docker Compose runs every service from the checkout with hot reload, plus PostgreSQL, RabbitMQ, and
Garage. The website is `http://localhost:5173`. `pnpm docker:logs` follows logs, `pnpm docker:down`
stops the stack, and `pnpm docker:reset` also deletes its volumes. Compose has no SIP edge; calls
need the VM checks or a deployed cluster.

```sh
pnpm lint
pnpm typecheck
pnpm test
pnpm exec playwright install chromium
pnpm test:integration
nix fmt
nix flake check
```

Unit tests state rules as [fast-check](https://fast-check.dev/) properties where the rule can be
written independently of the code, such as invariants, a spec's table of values, or a round trip.
Rules that can only be restated as the code's own formula or branches stay as worked examples.

Application integration tests build the deployment artifacts, start disposable PostgreSQL,
RabbitMQ, and Garage containers through Docker, and exercise HTTP and browser flows against fake
payment and DID providers. Their browser registrar is simulated; real SIP coverage comes from the VM
checks in `nix flake check`, which require KVM and run on x86_64.

## Code map

| Path                     | Responsibility                                                           |
| ------------------------ | ------------------------------------------------------------------------ |
| `apps/web/`              | REST-backed website, SIP.js softphone, static hosting, generated OpenAPI |
| `services/identity/`     | Businesses, users, sessions, support tickets                             |
| `services/pbx/`          | Extensions, call features, number routes, blocklists, SIP credentials    |
| `services/telephony/`    | Call-time projections, FreeSWITCH XML, call authorization, accounting    |
| `services/calls-media/`  | Call history, recordings, voicemail, greetings                           |
| `services/billing/`      | Prices, rating, subscriptions, invoices, payment collection              |
| `services/provisioning/` | Phone number search, purchase, renewal, release                          |
| `packages/contracts/`    | Public/internal contracts and event schemas                              |
| `packages/runtime/`      | HTTP, authentication, database, messaging helpers                        |
| `flake/images/`          | Application and SIP/media images                                         |
| `flake/nixos/`           | Platform manifests, fixed-host SIP placement, cluster inventory          |
| `test/`, `flake/tests/`  | Application integration and VM/protocol tests                            |

Public APIs live under `/api/v1`; `/openapi.json` is generated from the contracts in
`packages/contracts/src/api.ts`. Each service has its own guide where one exists:
[billing](services/billing/README.md) (with [signup payment](services/billing/ONBOARDING.md)),
[provisioning](services/provisioning/README.md), [calls/media](services/calls-media/README.md),
and [telephony](doc/telephony/DESIGN.md). Use [the deployment guide](doc/deploy/README.md) for
release promotion and the existing cluster, and [the service guide](doc/add-service.md) before
adding a deployable.

The [CI runner guide](doc/ci-runner.md) covers provisioning and maintaining the self-hosted Ubuntu
runner, and [the staging guide](doc/staging.md) covers bringing up the staging environment.

## Design decisions

- **Service ownership.** Each service owns its schema, migrations, and database role; other
  services hold its IDs only as references. PBX owns customer configuration and publishes full
  snapshots, which Telephony and Calls/media project locally so calls keep working while PBX,
  Provisioning, or Billing are down. Cross-service reads otherwise go through explicit internal RPCs.
- **Messaging.** `packages/runtime/src/messaging.ts` delivers events through a transactional outbox
  and inbox over RabbitMQ, at least once. Consumers deduplicate by event ID and ignore snapshots
  older than the revision they hold, so superseded snapshots can be skipped safely. Replicas
  consume a queue concurrently, so two snapshots of a new aggregate can insert the same row at
  once; `consume` retries a transaction that fails with a unique violation, which then takes the
  `ON CONFLICT` path. Any other handler error exits the process and leaves the event for
  redelivery.
- **Tenancy and SIP.** All businesses share one immutable SIP realm with globally unique SIP
  usernames; short extension numbers resolve inside the caller's business
  ([addenda](doc/requirements/AGENTS.md)). Phones and browsers use standard SIP digest. PBX returns
  the plaintext SIP password only when it creates an extension and keeps the HA1. The softphone
  receives HA1 only for the session user's own enabled extension. HA1 is password-equivalent: keep
  it out of logs, listings, browser storage, and query caches, and treat broker access (which
  carries `extension.upserted` snapshots) as security-sensitive.
- **Sessions.** Browsers and API clients use the same opaque session, as an HttpOnly cookie or a
  Bearer token. Website logout does not revoke an HA1 the softphone already received. The website
  clears session-specific query and router caches when authentication changes.
- **Money.** Billing owns financial policy and is the only service that talks to the payment
  gateway. Every new external call leg, including forwarded, ringing, and transferred legs, is
  authorized against Billing's projected policy. Each billable leg is charged separately; a logical
  call summary never adds A-leg and B-leg charges together.

## Working on the code

- SQL changes need generated (or hand-written) Drizzle migrations checked in. Never edit an
  applied migration. Kamailio's operational tables use its upstream SQL and table versions instead.
- Server and browser TypeScript are checked separately; narrow and validate rather than disabling
  checks.
- Nix source filters and the release catalog list their members explicitly, and Git-backed flakes
  see only tracked files: `git add` new files before `nix flake check`. Dependency changes also
  require updating the pnpm fetch hash.
- Prefer integration, domain, and protocol tests of observable behavior over configuration-count or
  implementation-shape assertions.
- Secrets belong outside Git and the Nix store. Local test success establishes only the behavior
  those tests exercise; public SIP reachability, failover, and capacity need their own evidence.

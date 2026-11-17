# CSE 356 Virtual PBX

A multi-tenant PBX built as a pnpm workspace with Hono/oRPC services, a React/TanStack website,
PostgreSQL, RabbitMQ, and Nix-built images deployed through NixOS/k3s.

Businesses sign up, pay by card, buy phone numbers, and configure extensions, forwarding, ring
groups, IVR menus, business hours, voicemail, and call recording. Kamailio and RTPEngine carry
internal SIP and browser calls; FreeSWITCH runs feature calls and bridges outbound PSTN calls.
[The course specification](doc/requirements/PROJECT.md) defines the required behavior, and
[the user flows](doc/user-flows.md) show which services each action touches.

## Local development

Use a Linux host with KVM. Enter `nix develop`, copy `.env.example` to `.env`, and fill in the
payment gateway keys and DID provider key. Reload direnv after editing `.env`.

```sh
pnpm install --frozen-lockfile
pnpm dev:init
pnpm dev
```

This runs a persistent single-node NixOS/k3s VM using the production deployment modules and locally
built images. The website is `https://pbx.localhost:4433`; SIP/WebRTC uses WSS on port 8443. TCP
signaling and UDP media forwards bind only to host loopback, so phones must run on the same host.

Once cert-manager issues the local certificate, export its CA from another terminal:

```sh
pnpm --silent dev:ca > /tmp/pbx-local-ca.crt
```

Import that CA into your browser's trusted authorities before opening the website. TLS verification
stays enabled. `pnpm dev:logs` follows application logs; `pnpm dev:down` powers off the VM.

Source changes use a rebuild/restart cycle: stop the VM and run `pnpm dev` again. Database state and
certificates persist. There is no hot reload. State defaults to
`${XDG_STATE_HOME:-$HOME/.local/state}/pbx-local`; `PBX_LOCAL_STATE` selects another directory.
`dev:init` creates credentials once and refuses to replace them. Non-secret gateway settings are in
`runtime/config.json` under that state directory; edit them explicitly and restart to apply changes.

```sh
pnpm lint
pnpm typecheck
pnpm test
pnpm exec playwright install chromium
pnpm test:integration
pnpm test:cluster
nix fmt
nix flake check
```

Application integration tests build the deployment artifacts, start disposable PostgreSQL,
RabbitMQ, and Garage containers through Docker, and exercise HTTP and browser flows against fake
payment and DID providers. Their browser registrar is simulated; real SIP coverage comes from the VM
checks in `nix flake check` and from `test:cluster`, which boots an isolated local VM, verifies
browser audio over trusted WSS, and checks restart persistence. Stop the development VM first
because the test uses the same loopback ports. Run heavy VM suites serially. Failed fixture disks
and logs are retained under `test/.state/` for diagnosis. VM checks require KVM and run on x86_64.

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
runner.

## Design decisions

- **Service ownership.** Each service owns its schema, migrations, and database role; other
  services hold its IDs only as references. PBX owns customer configuration and publishes full
  snapshots, which Telephony and Calls/media project locally so calls keep working while PBX,
  Provisioning, or Billing are down. Cross-service reads otherwise go through explicit internal RPCs.
- **Messaging.** `packages/runtime/src/messaging.ts` delivers events through a transactional outbox
  and inbox over RabbitMQ, at least once. Consumers deduplicate by event ID and ignore snapshots
  older than the revision they hold, so superseded snapshots can be skipped safely.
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

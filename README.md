# CSE 356 Virtual PBX

A multi-tenant PBX built as a pnpm workspace with Hono/oRPC services, a React/TanStack website,
PostgreSQL, RabbitMQ, and Nix-built images deployed through NixOS/k3s.

The working slice covers website authentication, members, extensions, runtime directory projection,
and call-history storage/search. Kamailio and RTPEngine provide internal SIP and browser calls;
carrier routing and durable real-call accounting remain unfinished. See [the handoff](HANDOFF.md)
for boundaries and [the course specification](doc/requirements/PROJECT.md) for required behavior.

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
Existing Compose data is separate and requires an explicit migration if it must be retained.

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

Application integration tests still require Docker for disposable PostgreSQL/RabbitMQ containers.
`test:cluster` boots an isolated local VM with fixture credentials, verifies browser media with a
trusted test CA, and checks restart persistence. Stop the development VM first because the test uses
the same loopback ports. Run heavy VM suites serially. Failed fixture disks and logs are retained
under `test/.state/` for diagnosis. Test coverage and limits are described in the
[telephony design](doc/telephony/DESIGN.md) and [deployment guide](doc/deploy/README.md).

## Code map

| Path                    | Responsibility                                                           |
| ----------------------- | ------------------------------------------------------------------------ |
| `apps/web/`             | REST-backed website, SIP.js softphone, static hosting, generated OpenAPI |
| `services/identity/`    | Businesses, users, sessions                                              |
| `services/pbx/`         | Extension configuration, assignments, SIP credentials                    |
| `services/telephony/`   | Runtime directory projection, XML, accounting adapters                   |
| `services/calls-media/` | Call sessions/legs and history                                           |
| `services/billing/`     | Catalog, usage intake, pure financial calculations                       |
| `packages/contracts/`   | Public/internal contracts and event schemas                              |
| `packages/runtime/`     | HTTP, authentication, database, messaging helpers                        |
| `flake/images/`         | Application and SIP/media images                                         |
| `flake/nixos/`          | Platform manifests, fixed-host SIP placement, cluster inventory          |
| `test/`, `flake/tests/` | Application integration and VM/protocol tests                            |

Public APIs live under `/api/v1`; `/openapi.json` is generated from the contracts. Service ownership,
separate schemas, and consumer-owned runtime projections keep customer configuration and call-time
execution explicit. Read [the service guide](doc/add-service.md) before adding a deployable.

Use [the deployment guide](doc/deploy/README.md) for release promotion and the existing cluster.
Secrets belong outside Git and the Nix store. Deployment, public SIP reachability, active-call
failover, and capacity require their own evidence; local test success establishes only the behavior
those tests exercise.

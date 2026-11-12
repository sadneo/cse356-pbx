# CSE 356 Virtual PBX

A multi-tenant PBX built as a pnpm workspace with Hono/oRPC services, a React/TanStack website,
PostgreSQL, RabbitMQ, and Nix-built images deployed through NixOS/k3s.

The working slice covers website authentication, members, extensions, runtime directory projection,
and call-history storage/search. Kamailio provides SIP registration; media, actual calls, and the
remaining course features are under development. See [the handoff](HANDOFF.md) for boundaries and
[the course specification](doc/requirements/PROJECT.md) for required behavior.

## Local development

Enter `nix develop` for workspace tooling, and provide a running Docker daemon:

```sh
pnpm install --frozen-lockfile
pnpm dev
```

The website runs at `http://localhost:5173` by default. `pnpm dev:check` exercises the HTTP/event
slice; `pnpm dev:down` stops it. Compose runs the application development environment; SIP protocol
tests use isolated NixOS VMs.

```sh
pnpm lint
pnpm typecheck
pnpm test
pnpm exec playwright install chromium
pnpm test:integration
nix fmt
nix flake check
```

Integration tests use disposable PostgreSQL/RabbitMQ containers and isolated built application
artifacts. NixOS VM tests require KVM. Test coverage and limits are described in the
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

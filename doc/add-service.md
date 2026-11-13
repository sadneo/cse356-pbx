# Add a service

## 1. Create the workspace

Use [services/billing](../services/billing) as a small backend reference. Create
`services/example` with `package.json`, `package.nix`, `tsdown.config.ts`, and `src/main.ts`.
Set the package name and Nix `workspaceName` to `@pbx/example`, and the Nix `pname` to
`pbx-example`. Check current dependency versions when adding dependencies, then run
`pnpm install` to update the lockfile.

Use `serverConfig` from `@pbx/build` to produce a self-contained `dist/main.mjs`. Use
`createApp` and `listen` from `@pbx/runtime/http` for `/healthz`, `/readyz`, and the HTTP
listener. Containers run as an unprivileged user with a read-only root filesystem.
Public JSON mutations require `Content-Type: application/json` when a body is sent. Configured WAV
upload routes accept `audio/wav`. Bodyless operations
accept requests without a Content-Type header; form content types and cross-origin mutations remain
rejected by the shared HTTP middleware.

## 2. Register it

Add an entry to [services/catalog.json](../services/catalog.json):

```json
{
  "example": {
    "path": "services/example",
    "package": "example",
    "databaseRole": "pbx_example"
  }
}
```

The key names the Kubernetes service and GHCR image suffix. `package` names the Nix package;
its image package is `example-image`. The catalog drives packaging, publishing, deployments,
database roles, secret generation, and test inventories. Set `databaseRole` to `null` for a
service without a database; configure any additional environment variables in
[services.nix](../flake/nixos/platform/services.nix).

## 3. Add storage and API behavior

- For database services, follow billing's `src/schema.ts`, `drizzle.config.ts`, and build config.
  The schema name matches the catalog key with hyphens replaced by underscores. Keep the
  `pgSchema` declaration module-private so generated migrations use the CNPG-managed schema.
  Call `database` from `@pbx/runtime/database` to support the deployment's `--migrate` command.
  Generate and commit migration SQL and metadata with `pnpm --filter @pbx/example db:generate`.
- Define public endpoints in [packages/contracts/src/api.ts](../packages/contracts/src/api.ts),
  include them in `publicApi`, and implement them in the service.
- Add public path prefixes to the ingress in
  [services.nix](../flake/nixos/platform/services.nix) and the test ingress in
  [test/integration.test.ts](../test/integration.test.ts). Add integration cases for the new API.
  Shared event contracts belong in `packages/contracts`.

## 4. Verify and release

```sh
nix fmt
nix flake check
nix build .#example .#example-image --no-link
pnpm test:integration
```

Integration tests require Docker. Run them inside `nix develop`, which provides matching Playwright
Chromium browsers through `PLAYWRIGHT_BROWSERS_PATH`.
Run `nix build .#platform-vm --no-link -L` for the full offline deployment test.

Before deploying a database service, add its `pbx-example-database` Secret to the protected
runtime secrets manifest using the fields in [scripts/secrets.ts](../scripts/secrets.ts).
Preserve existing credentials; the generator creates fresh credentials for every service.
CI publishes the catalog's images. Follow the [deployment guide](deploy/README.md) to make
the new GHCR package public, promote its release, and deploy.
Source checks use locally built images, so services can land before their first registry release.

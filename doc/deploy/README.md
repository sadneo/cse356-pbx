# Deployment

Run these commands from the repository root. This deploys the development HTTP/event slice, not a
working SIP/media call path.

## Setup

Enter the dev shell (or use `direnv allow`):

```sh
nix develop
```

Include the repository's SSH aliases in `~/.ssh/config`, before broad `Host *` settings, using the
absolute path to your checkout:

```sshconfig
Include /absolute/path/to/cse356-pbx/ssh_config
```

Keep private key paths in your personal SSH configuration, not the repository. Check access:

```sh
ssh cluster-1 hostname
ssh cluster-2 hostname
ssh cluster-3 hostname
```

`cluster-1` has the floating IP; the other nodes use it as a jump host. Node addresses, SSH
authorized keys, and public hostname are in `flake/nixos/default.nix` and `ssh_config`. All three
nodes are k3s servers; only `cluster-1` bootstraps etcd and installs the shared manifests.

`flake/nixos/platform/` defines the shared platform and is exported as `nixosModules.default`.
`nixosConfigurations` contains the named cluster nodes. Tests instantiate the shared module with
their own settings. To build an OpenStack image, use `just build-image cluster-1`. Deployments
use Colmena through `deploy-services` and `test-services`.

## Publish, promote, and deploy

After main-branch checks pass, [CI](../../.github/workflows/ci.yaml) streams the catalog's
images to GHCR, verifies anonymous digest access, evaluates the production cluster with the
candidate release, and saves a `pbx-release` artifact. Skopeo
buffers each image on temporary disk; publishing uses DockerTools streams rather than storing
full archives in Nix. New GHCR packages must be public; set their visibility and rerun CI if
anonymous verification fails.

Source checks use locally built images. Production nodes live
under `colmenaHive.nodes` and `nixosConfigurations` and use registry digests. Promotion validates the candidate against the
current catalog and evaluates every production node before updating `flake/release.json`.

With `gh` authenticated, select a successful main-branch release:

```sh
just promote <commit-sha>
git diff -- flake/release.json
```

Review and commit `flake/release.json`, then deploy separately:

```sh
nix fmt
nix flake check
just deploy-services '@cluster'
```

Colmena copies system closures and activates the selected hosts; workloads pull the promoted
GHCR digests. Local image archives are preloaded in offline VM tests.

For changes that restart k3s, deploy one node at a time and verify recovery before continuing.
`--parallel 1` serializes activation but does not wait for Kubernetes readiness:

```sh
just deploy-services cluster-1
ssh cluster-2 'k3s kubectl wait --for=condition=Ready node/cluster-1 --timeout=5m'
just deploy-services cluster-2
ssh cluster-3 'k3s kubectl wait --for=condition=Ready node/cluster-2 --timeout=5m'
just deploy-services cluster-3
ssh cluster-2 'k3s kubectl wait --for=condition=Ready node/cluster-3 --timeout=5m'
```

Stop if a node does not recover. Do not restart another server while quorum is degraded.

To activate without changing the boot default:

```sh
just test-services cluster-1
```

> [!WARNING]
> This is a real deployment, not a dry run. Rebooting does not undo database migrations or other
> persistent Kubernetes changes.

## Verify and troubleshoot

```sh
ssh cluster-2 'k3s kubectl get nodes'
ssh cluster-2 'k3s kubectl get pods -A -o wide'
ssh cluster-2 'k3s kubectl get clusters.postgresql.cnpg.io,rabbitmqclusters.rabbitmq.com -n pbx'
ssh cluster-2 'k3s kubectl wait --for=condition=Available deployments --all -n pbx --timeout=10m'
ssh cluster-2 'k3s kubectl get certificate,ingress -n pbx'
curl --fail https://cattle-not-pets.cse356.compas.cs.stonybrook.edu/openapi.json -o /dev/null
```

Inspect current application logs, the previous crashed container, or migrations:

```sh
ssh cluster-2 'k3s kubectl logs -n pbx deployment/pbx -c pbx --timestamps --tail=100 -f'
ssh cluster-2 'k3s kubectl logs -n pbx deployment/pbx -c pbx --previous --timestamps'
ssh cluster-2 'k3s kubectl logs -n pbx deployment/pbx -c migrate --tail=100'
ssh cluster-2 'k3s kubectl get events -n pbx --sort-by=.metadata.creationTimestamp'
ssh cluster-1 'journalctl -u k3s --no-pager -n 100'
```

Replace `pbx` after `deployment/` and `-c` with the application name as needed. Services currently
log mainly errors, so an empty log is not itself a failure. CrashLoopBackOff retries the container;
fix the logged cause rather than deleting stateful resources. Initial migrations may retry while
dependencies start.

## Local deployment test

```sh
nix build .#platform-vm --no-link -L
```

This boots one 4-vCPU/4-GB NixOS VM using preloaded images, then tests PostgreSQL, RabbitMQ,
application readiness, HTTPS ingress, authentication, extensions, and event delivery. It requires
KVM and does not test multi-node failover, public Let's Encrypt issuance, or real calls. The
[Platform VM workflow](../../.github/workflows/platform-vm.yaml) runs it nightly and supports
manual runs from GitHub Actions. PR and main-branch CI run `nix flake check` and the application
integration suite; the full platform VM test runs separately. External image pins for both supported
architectures are in `flake/tests/platform-images.json`; update them when production image versions
change.

## First-time secrets only

> [!WARNING]
> The existing cluster already has its secrets. **Do not run this during routine deployment or
> overwrite the existing file.**

On a confirmed fresh `cluster-1`:

Supply `STRIPE_SECRET_KEY` through the protected environment before generating secrets. Billing
alone receives it from `pbx-billing-gateway`. Configure the platform role's `stripePublicKey`,
`stripeApiUrl`, and `stripeJsUrl` public options as described in
[Billing configuration](../../services/billing/README.md#configuration). Existing clusters need
the gateway Secret added deliberately while preserving their database and internal credentials.

```sh
pnpm install --frozen-lockfile
set -o pipefail
pnpm --silent secrets:generate |
  ssh cluster-1 'umask 077; install -d -m 0700 /var/lib/pbx-platform; set -C; cat > /var/lib/pbx-platform/secrets.yaml'
```

This refuses to overwrite an existing file. Back it up securely outside Git and the Nix store. Do
not print its contents. Colmena separately retrieves the k3s join token from `cluster-1` and
installs it on joining nodes.

The floating IP/DNS and OpenStack security groups must already be configured. Only expose the
intended public ports; restrict control-plane, etcd, kubelet, and Flannel access to cluster peers.
Storage is `local-path`: replicas are not backups, and backup/restore and node-loss recovery are
not yet verified.

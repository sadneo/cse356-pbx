# Deployment

Run these commands from the repository root. The platform includes the HTTP/event slice and a
fixed-host Kamailio/RTPEngine edge for internal calls. Carrier routing and durable real-call
accounting remain unfinished.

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
authorized keys, and public hostname are in `flake/nixos/default.nix` and `ssh_config`. The first three
nodes are k3s servers; `cluster-4` is an agent. Only `cluster-1` bootstraps etcd and installs the shared
manifests.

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
GHCR digests. Kamailio and RTPEngine images are built and preloaded on their selected fixed host;
it is separate from the application release catalog. Local application images are also preloaded
in offline VM tests.

For SIP activation, promote a release containing Telephony's directory-view migration and
`--configure-kamailio` command before deploying the corresponding Nix configuration. Provision the
additional credential described below. Existing promoted application images may predate that
interface; changing only the node configuration does not update registry-backed applications.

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

Replace `pbx` after `deployment/` and `-c` with the application name as needed. Billing's scheduled
scans run in `deployment/billing-worker` (container `billing`). Services currently
log mainly errors, so an empty log is not itself a failure. CrashLoopBackOff retries the container;
fix the logged cause rather than deleting stateful resources. Initial migrations may retry while
dependencies start.

Kamailio and RTPEngine use `imagePullPolicy: Never` and wait for k3s to import their local image
archives. Cold imports on the course volumes can exceed the deployment progress deadline. Check
`journalctl -u k3s` for import completion and `k3s crictl images` for the expected image tags before
diagnosing `ErrImageNeverPull` as a missing image. Retry rollout verification after imports finish.

## Garage storage

The Garage node list and disk devices are configured in `flake/nixos/default.nix`. Each Garage node
mounts its dedicated disk at `/srv/garage`; pre-bound local volumes keep metadata and data on that
node. The disk service formats devices with no recognized signature and preserves existing
filesystems. Verify disk identities and contents before activation. Provision the disk mounts on
every Garage node before installing the shared Garage manifests on `cluster-1`.

Preserve the existing `pbx-garage` Secret. The promoted calls-media image must support
`--configure-storage`; the bootstrap Job configures the cluster layout, audio bucket, and application
key. A changed Job specification receives a new name. Verify the workload and bootstrap together:

```sh
ssh cluster-2 'k3s kubectl rollout status statefulset/garage -n pbx --timeout=10m'
ssh cluster-2 'k3s kubectl wait --for=condition=Complete job -l app=garage-configure -n pbx --timeout=10m'
ssh cluster-2 'k3s kubectl exec -n pbx garage-0 -- /garage status'
ssh cluster-2 'k3s kubectl exec -n pbx garage-0 -- /garage layout show'
ssh cluster-2 'k3s kubectl get pvc -n pbx'
```

Check that all Garage nodes are healthy, resync queues drain, and claims bind to the intended local
volumes. Verify an S3 write/read/delete using the calls-media credentials without printing them.
Garage replication tolerates a replica failure; backup/restore and permanent node-loss recovery
require separate verification.

## Local deployment test

PR and main-branch CI run `nix flake check` and the application integration suite. The
`nix build .#checks.x86_64-linux.kamailio-vm --no-link -L` test exercises the SIP image
with PostgreSQL and remote SIPp clients, including identity binding and contact persistence. Normal
`nix flake check` includes it. These tests provide all disposable fixtures and need no live-cluster
secrets or course credentials. `pnpm test:cluster` separately verifies real browser audio over
trusted WSS, hold/resume, hangup, relay cleanup, and local-cluster restart persistence. See the
root README for its local VM workflow.

## SIP activation and manual registration

Kamailio is pinned to the floating-IP owner configured in `flake/nixos/default.nix`. Only that host
opens UDP 5060 and TCP 5060, 5061, and 8443 in the NixOS firewall. Permit the same public ports in the
OpenStack security group when activating the edge, along with the RTPEngine media range
(`mediaPorts` in [sip-edge.nix](../../flake/nixos/platform/sip-edge.nix), UDP 20000-29999 by default).
Keep database, Kubernetes, FreeSWITCH, and RTPEngine control ports private.

The host-networked SIP edge reaches PostgreSQL through an explicit network-policy allowance.
`sipEdge.privateAddress` and `sipEdge.extraSourceAddresses` identify its permitted IPv4 sources.
On the SIP host, inspect `ip -4 address show dev flannel.1` and `ip route get <database-pod-IP>` when
checking connectivity. Keep the configured extra addresses aligned with the host's Flannel address
if the node or its PodCIDR allocation changes.

Provision the SIP edge Secrets (Kamailio database and FreeSWITCH event socket) only when their
credential file and Kubernetes Secrets are absent:

```sh
set -o pipefail
pnpm --silent secrets:generate --kamailio |
  ssh cluster-1 'umask 077; set -C; cat > /var/lib/pbx-platform/kamailio-secret.yaml'
```

This refuses to overwrite the file. Preserve `/var/lib/pbx-platform/secrets.yaml` and its existing
credentials. The normal first-time secrets command below generates application secrets; this separate
Kamailio file is also required by the named cluster configuration. Back up both securely. The module
supports supplying the Secret through an existing secret-management workflow instead.

After release promotion and an explicitly authorized deployment:

```sh
ssh cluster-1 'k3s kubectl rollout status deployment/telephony -n pbx --timeout=5m'
ssh cluster-1 'k3s kubectl rollout status deployment/kamailio-1 -n pbx --timeout=5m'
ssh cluster-1 'k3s kubectl logs -n pbx deployment/telephony -c configure-kamailio --tail=30'
ssh cluster-1 'k3s kubectl logs -n pbx deployment/kamailio-1 -c kamailio --tail=30'
```

Create an extension through the website/API and keep its creation-only SIP password securely. Wait
until `/api/v1/runtime/extensions/{id}` reports the applied revision, then configure Linphone or
another SIP client with the returned globally unique SIP username, original password, and shared
realm. Use the public hostname as registrar/proxy with UDP/TCP 5060 or TLS 5061 and normal certificate
verification. The short extension number is a business-local dial target; registration uses the
generated SIP username. Dial another enabled extension's short number within the same business.
For the first deployment, verify public registration, two-way audio, hold/resume, hangup from either
side, and relay cleanup with controlled internal calls. Local VM coverage does not establish public
SIP/RTP reachability through the cloud firewall and NAT.

Kamailio reads the existing certificate Secret at startup. After certificate renewal, restart only
its deployment to load the updated certificate:

```sh
ssh cluster-1 'k3s kubectl rollout restart deployment/kamailio-1 -n pbx'
```

This interrupts SIP connections and requires client reconnect/re-registration. Automatic certificate
reload and call-aware draining remain follow-up work. The single pinned edge has no host/public-IP
failover yet. See [the telephony design](../telephony/DESIGN.md) for protocol coverage and next steps.

## Operator password

From the repository root, configure or update the operator password:

```sh
pnpm operator:set-password root@<cluster1-ip>
```

The command prompts twice with input hidden, generates the password hash, and updates only the
`pbx-operator` Secret in `/var/lib/pbx-platform/secrets.yaml` over SSH. Other credentials are
preserved. It applies that Secret, restarts Identity, waits for rollout, and prints the HTTPS
login URL. Log in with username `operator`. Updating the hash invalidates existing operator sessions;
the restart can briefly interrupt authentication requests. Back up the updated manifest securely.

Requires local Bash, the repository's Node.js/pnpm environment, and root SSH access to cluster-1.
The remote host needs Bash, `flock`, standard coreutils, and `k3s`. The secrets file must already
exist as a regular file containing Kubernetes Secrets or Lists of Secrets. The command refuses
malformed manifests, duplicate Secret definitions, and files changed during the update.

If applying the Secret fails after the file is saved, rerun the command to finish. If rollout
fails, inspect Identity's deployment and pods. Keep `PUBLIC_ORIGIN` aligned with the HTTPS site;
HTTP login requests are rejected by the origin check. No GitHub Actions secret is required.

## First-time secrets only

> [!WARNING]
> The existing cluster already has its secrets. **Do not run this during routine deployment or
> overwrite the existing file.**

On a confirmed fresh `cluster-1`:

Supply `STRIPE_SECRET_KEY` and `DIDWW_API_KEY` through the protected environment before generating
secrets. Billing alone receives the Stripe key from `pbx-billing-gateway`; Provisioning receives
the DID provider key from `pbx-didww`. Configure the platform role's `stripePublicKey`,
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
PostgreSQL and RabbitMQ use `local-path`; Garage uses dedicated local volumes. Backup/restore and
node-loss recovery require separate verification.

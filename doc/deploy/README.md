# Deployment

Run these commands from the repository root. The platform runs the application services, their
PostgreSQL, RabbitMQ, and Garage dependencies, a replicated SIP edge (Kamailio and RTPEngine), and
FreeSWITCH.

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
nodes are k3s servers; `cluster-4` through `cluster-7` are agents. Only `cluster-1` bootstraps etcd and installs the shared
manifests.

`flake/nixos/platform/` defines the shared platform and is exported as `nixosModules.default`.
Each component is a module that adds its Kubernetes objects to `services.k3s.manifests` on the
deploy node. Helm charts go in `services.pbx.platform.helmCharts`
([helm-charts.nix](../../flake/nixos/platform/helm-charts.nix)), which installs them from the deploy
node and serves the chart from every server, since k3s' Helm jobs can reach any of them. The
packaged charts are in [flake/packages/charts](../../flake/packages/charts/default.nix).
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
GHCR digests. The Kamailio image is built and preloaded on the edge nodes, the RTPEngine image on
every media node, and the FreeSWITCH image on every node it may run on; they are separate from the application release catalog. Local application images are also preloaded
in offline VM tests.

Changing only the node configuration does not update registry-backed applications; promote a
release for application changes.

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

Kamailio, RTPEngine, and FreeSWITCH use `imagePullPolicy: Never` and wait for k3s to import their local image
archives. Cold imports on the course volumes can exceed the deployment progress deadline. Check
`journalctl -u k3s` for import completion and `k3s crictl images` for the expected image tags before
diagnosing `ErrImageNeverPull` as a missing image. Retry rollout verification after imports finish.

### Ingress

Web traffic follows the floating IP to whichever edge node holds the virtual address. k3s ServiceLB
listens on ports 80 and 443 of every node and forwards to the Traefik replicas, which may run on
other nodes. Every node opens TCP 80 and 443 and UDP 443 (HTTP/3) in the NixOS firewall; the
OpenStack security group of each edge node's port must permit the same ports.

[services.nix](../../flake/nixos/platform/services.nix) overrides the bundled Traefik chart through
a `HelmChartConfig` and compresses text responses with a `compress` middleware on the `pbx` Ingress.
Browsers switch to HTTP/3 after the first response's `Alt-Svc` header. To check both:

```sh
curl -s -o /dev/null -D - --compressed https://<host>/ | grep -iE 'alt-svc|content-encoding'
curl -sI --http3-only https://<host>/
```

### DNS

Every node runs NodeLocal DNSCache ([node-local-dns.nix](../../flake/nixos/platform/node-local-dns.nix)),
a DaemonSet in `kube-system` that answers on the cluster DNS address (`10.43.0.10`) and forwards
misses to CoreDNS over TCP. When the upstream resolver fails, the cache keeps answering from
expired entries for up to 24 hours and refreshes them in the background. The packaged chart turns
off SERVFAIL caching, which would otherwise replace those stale answers with errors. Each node
should show both cache addresses on its `nodelocaldns` interface:

```sh
ssh cluster-2 'k3s kubectl get pods -n kube-system -l app.kubernetes.io/name=node-local-dns -o wide'
ssh cluster-1 'ip -4 address show dev nodelocaldns'
```

If the cache stops, it removes its iptables rules and lookups go to CoreDNS directly.

### Monitoring and SIP capture

Grafana is served at `/grafana` on the public host. Its datasources are VictoriaMetrics (metrics)
and VictoriaLogs, which holds every container's stdout and stderr for 14 days; search logs from
Grafana's Explore view.

Dashboards are Nix expressions in
[flake/nixos/platform/dashboards](../../flake/nixos/platform/dashboards), shipped as a ConfigMap
that Grafana's sidecar loads; change them there, since edits saved in the Grafana UI are
overwritten. The operations overview covers service health, container and node saturation, HTTP
traffic, calls, and RabbitMQ. The Kamailio dashboard breaks down SIP traffic, registrations,
dialogs, connections, and how long INVITEs and REGISTERs wait for their first reply per edge pod,
from the metrics each Kamailio serves on port 9494 of its
node. The OpenStack security group must admit that port, like node-exporter's 9100, only from
cluster peers.

Homer ([homer.nix](../../flake/nixos/platform/homer.nix)) stores the SIP messages Kamailio and
FreeSWITCH send, and RTPEngine's RTCP quality reports, for 1 day. They reach its HEP Service at the
fixed address `10.43.0.60:9060`, which admits HEP only from the edge, FreeSWITCH, and media node
addresses and `sipEdge.extraSourceAddresses`. Homer has no public route; `just homer` tunnels its
UI over SSH to `http://localhost:8080`. On its first start with an empty volume, Homer prints a
one-time password for `admin`:

```sh
ssh cluster-1 'k3s kubectl logs -n pbx deployment/homer | grep bootstrap_password'
```

Homer's dashboards and the IP aliases in its call ladders are Nix expressions in
[homer-dashboards.nix](../../flake/nixos/platform/homer-dashboards.nix) and
[homer.nix](../../flake/nixos/platform/homer.nix). They ship as the `homer-provisioning` ConfigMap,
and a sidecar in the Homer pod saves them as shared dashboards within a minute of each change,
without restarting Homer. It signs in as `provisioner`, an admin account the pod's init container
gives a fresh random password on every start. Change dashboards there, since edits saved in the
Homer UI are overwritten by the next change, and dashboards removed from the file are deleted. The
sidecar image is preloaded on every node, so deploy every node before Homer can schedule onto it.

## Garage storage

Each Garage replica keeps its metadata (`meta/`) and blocks (`data/`) on its own ext4 Cinder volume,
mounted at `/var/lib/garage`. `garageVolumes` in `flake/nixos/default.nix` lists the volume IDs in
StatefulSet ordinal order, and [garage.nix](../../flake/nixos/platform/garage.nix) pre-binds one
PersistentVolume to each pod's claim. The Cinder CSI driver attaches the volume wherever the pod
schedules, and no two replicas share a node. The `garage-cinder` class has no provisioner, so a
claim that misses its volume stays pending instead of starting a replica on a blank disk. The
volumes are kept (`Retain`) when their PersistentVolumes are deleted.

The Garage StatefulSet uses `OnDelete`: a changed pod spec takes effect only when its pod is
deleted. Delete one pod at a time and wait for `garage status` to show all nodes healthy before
the next, since losing two replicas stops writes.

To grow the volumes, raise each claim (`k3s kubectl patch pvc storage-garage-N -n pbx`), then raise
`volumeSize` and `dataSize` in garage.nix to match. The garage-configure Job refuses to change an
existing layout, so stage a new capacity by hand first: `garage layout assign -c <N>GiB <id>` for
each node, then `garage layout apply --version <next>`.

Preserve the existing `pbx-garage` Secret. The bootstrap Job configures the cluster layout, audio
bucket, and application key. A changed Job specification receives a new name. Verify the workload
and bootstrap together:

```sh
ssh cluster-2 'k3s kubectl wait --for=condition=Ready pod -l app=garage -n pbx --timeout=10m'
ssh cluster-2 'k3s kubectl wait --for=condition=Complete job -l app=garage-configure -n pbx --timeout=10m'
ssh cluster-2 'k3s kubectl exec -n pbx garage-0 -- /garage status'
ssh cluster-2 'k3s kubectl exec -n pbx garage-0 -- /garage layout show'
ssh cluster-2 'k3s kubectl get pvc -n pbx'
```

Check that all Garage nodes are healthy and their resync queues drain. Garage's memory limit also
bounds its page cache, which must hold the SQLite metadata (`meta/`, a database plus its WAL). When
the metadata outgrows the limit, lookups read the volume and hit its IOPS cap, peers time out each
other's pings, and writes fail for lack of quorum. Compare the size of `meta/` with the limit in
garage.nix when resizing. Verify an S3 write/read/delete using the calls-media credentials without
printing them. Garage replication tolerates a replica failure; backup/restore and permanent
node-loss recovery require separate verification.

PR and main-branch CI run `nix flake check` (including the SIP VM suites) and the application
integration suite. These tests provide their own fixtures and need no live-cluster secrets or course
credentials.

## SIP activation and manual registration

The SIP edge runs on the nodes in `sipEdge.nodes` (`flake/nixos/default.nix`); FreeSWITCH runs
`sipEdge.freeswitchReplicas` instances, each on its own node from `sipEdge.freeswitchNodes`, and RTPEngine on every node in `sipEdge.mediaNodes`. keepalived on the edge
nodes holds the virtual address (`sipEdge.virtualAddress`) that the floating IP points at, so web
and SIP traffic reach whichever edge node is active; the preferred node takes it back a minute
after recovering. Edge nodes open UDP 5060 and TCP 5060, 5061, and 8443 in the NixOS firewall.
Permit the same public ports in the OpenStack security group of every edge node's port. Each media
node needs its own floating IP on its port (`mediaPublicAddresses` in `flake/nixos/default.nix`)
and a security group permitting the RTPEngine media range (`mediaPorts` in
[sip-edge.nix](../../flake/nixos/platform/sip-edge.nix), UDP 20000-29999 by default); the `tele`
group covers both. Every FreeSWITCH node must accept UDP 5080 from the edge nodes and the virtual
address, and UDP 16384-19999 from the media nodes. Keep database, Kubernetes, FreeSWITCH, DMQ (UDP 5090), and
RTPEngine control ports private.

The edge rolls one node at a time; the restarting node gives up the virtual address and copies
registrations from its peer when it returns. The peer loads calls in progress from PostgreSQL on
their next in-dialog request, so they continue. Calls set up within 5 s before the handover may
drop. To see which node is active, run
`ip -br -4 addr show ens3` on each edge node. To see which FreeSWITCH instances Kamailio routes to, run
`kamcmd -s unix:/run/kamailio/kamailio_ctl dispatcher.list` in a Kamailio container; active
instances show `FLAGS: AP`, and `DLGLOAD` counts the calls Kamailio sent each one. A FreeSWITCH
rollout replaces one instance at a time, and each stopping instance takes no new calls and waits
up to 10 minutes for its calls to end.

The host-networked edge and FreeSWITCH reach PostgreSQL and the services through an explicit
network-policy allowance. `sipEdge.nodes`, `sipEdge.freeswitchNodes`, and
`sipEdge.extraSourceAddresses` identify their permitted IPv4 sources; the latter covers the pod
network (`10.42.0.0/16`), which hosts send from through Flannel. When checking connectivity, run
`ip -4 address show dev flannel.1` and `ip route get <database-pod-IP>` on the node: the route's
`src` must be the node's `10.42.N.0` address. dhcpcd ignores Flannel, CNI, and veth interfaces so
it cannot give `flannel.1` a link-local address that the node would send from instead.

Provision the SIP edge Secrets (Kamailio database and FreeSWITCH event socket) only when their
credential file and Kubernetes Secrets are absent:

```sh
set -o pipefail
pnpm --silent secrets:generate --kamailio |
  ssh cluster-1 'umask 077; set -C; cat > /var/lib/pbx-platform/kamailio-secret.yaml'
```

This refuses to overwrite the file. Back it up securely, like the application secrets below.

Outbound PSTN calls need the `pbx-pstn` Secret; the edge handles internal calls without it. With
`PSTN_US_USERNAME`, `PSTN_US_PASSWORD`, `PSTN_INTL_USERNAME`, and `PSTN_INTL_PASSWORD` (from Course
Services) in the environment, `pnpm --silent secrets:generate --pstn` prints its manifest. Apply it
to the `pbx` namespace without saving it in Git or the Nix store, then restart the edge
(`kubectl rollout restart daemonset/sip-edge -n pbx`).

After release promotion and an explicitly authorized deployment:

```sh
ssh cluster-1 'k3s kubectl rollout status deployment/telephony -n pbx --timeout=5m'
ssh cluster-1 'k3s kubectl rollout status daemonset/sip-edge -n pbx --timeout=5m'
ssh cluster-1 'k3s kubectl rollout status deployment/freeswitch -n pbx --timeout=5m'
ssh cluster-1 'k3s kubectl logs -n pbx deployment/telephony -c configure-kamailio --tail=30'
ssh cluster-1 'k3s kubectl logs -n pbx daemonset/sip-edge -c kamailio --tail=30'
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

Kamailio reads the existing certificate Secret at startup. After certificate renewal, restart the
edge to load the updated certificate:

```sh
ssh cluster-1 'k3s kubectl rollout restart daemonset/sip-edge -n pbx'
```

TCP, TLS, and WSS clients reconnect to the replacement; UDP registrations carry over. See
[the telephony design](../telephony/DESIGN.md) for protocol coverage and remaining work.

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
[Billing configuration](../../services/billing/README.md#configuration).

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
PostgreSQL, RabbitMQ, Garage, Grafana, VictoriaMetrics, VictoriaLogs, and Homer use Cinder volumes
and can reschedule across nodes. RabbitMQ runs one replica per
node (required pod anti-affinity), because quorum queues need two of three members to survive a
node loss. Quorum queues fsync on every publish and ack, so RabbitMQ needs low-latency storage; the
root-disk `local-path` class is too slow. Backup/restore and node-loss recovery require separate verification.

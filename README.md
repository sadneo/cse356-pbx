# cse356-pbx

One OpenStack NixOS VM runs FreeSWITCH, the Rust configuration backend, and a
single-node k3s cluster hosting two Next.js replicas. Traefik routes HTTP on
port 80 to the frontend pods on port 3000.

## Build and update the VM

The image currently uses NixOS's OpenStack configuration. OpenStack versus the
previous generic raw image is still to be agreed with Isaac. The host authorizes
the `aidan@waka` and `aidan@babel` public keys and also supports OpenStack's
metadata-provided key pair. SSH password authentication is disabled.

```sh
nix build path:.#nixosConfigurations.telephony.config.system.build.images.openstack
```

Upload the resulting image with its matching disk format and firmware settings.
Allocate at least 20 GB of disk; start with 2 vCPUs and 4 GB RAM. Allow inbound
TCP 22 from your IP and TCP 80 publicly in the OpenStack security group, plus
outbound internet access for k3s components and application images.

To update an existing compatible OpenStack VM:

```sh
export VM=root@YOUR_FLOATING_IP
nixos-rebuild switch --flake path:.#telephony --target-host "$VM"
```

Preserve the existing host's `system.stateVersion` when adopting its OS
configuration. The generic raw VM's boot and disk configuration differs; agree
on the image configuration before migrating that VM.

## Deploy the frontend

Run from the repository root. Choose a public container repository so the VM can
pull images without credentials:

```sh
nix shell nixpkgs#skopeo -c skopeo login ghcr.io
export VM=root@YOUR_FLOATING_IP
export IMAGE_REPOSITORY=ghcr.io/YOUR_USER/cse356-frontend
nix run path:.#deploy
```

Deployment builds the frontend container with Nix, pushes a tag derived from its
Nix store hash, applies `k3s/frontend.yaml` over SSH, and waits for both replicas
to roll out. Docker and local kubectl are not required. If GHCR creates a private
package on first push, make it public and rerun deployment.

Frontend updates do not require rebuilding the OS image. If the VM has a legacy
baked-in frontend manifest, remove it before using this deployment command:

```sh
ssh "$VM" 'rm -f /var/lib/rancher/k3s/server/manifests/frontend.yaml'
```

Verify after deploying:

```sh
ssh "$VM" 'systemctl is-active pbx freeswitch k3s'
ssh "$VM" 'k3s kubectl get pods,svc,ingress'
export BASE_URL=http://YOUR_FLOATING_IP
pnpm --dir frontend test
```

The frontend is currently a placeholder and does not control FreeSWITCH. The
Kubernetes API remains closed externally. Both frontend replicas share one VM.

## Local frontend development and checks

```sh
nix develop path:.
pnpm --dir frontend install --frozen-lockfile
pnpm --dir frontend dev
```

Open `http://localhost:3000`. With the server running, run
`pnpm --dir frontend test` in another terminal inside the development shell.

The development shell provides Node.js 24 and pnpm 12.9.0, matching the
`packageManager` version pinned in `frontend/package.json`.

```sh
nix build path:.#frontend-image -o result-frontend
nix fmt
nix flake check path:. --accept-flake-config --print-build-logs
```

Flake checks cover formatting, the built frontend's HTTP responses, FreeSWITCH
module loading, and SIP registration against the Rust backend. Telephony tests
do not start k3s. When changing dependencies, use `pnpm --dir frontend add` or
`pnpm --dir frontend remove` and commit the updated `frontend/pnpm-lock.yaml`.
Set `pnpmDeps.hash` in `frontend/image.nix` to `""`, build the frontend image,
and replace it with the hash reported by Nix's hash-mismatch error.

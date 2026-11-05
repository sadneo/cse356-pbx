# cse356-pbx

A PBX with FreeSWITCH, a Rust backend, and a Next.js frontend running on k3s,
deployed to NixOS.

## Develop

Run commands from the repository root.

```sh
nix develop
pnpm --dir frontend install --frozen-lockfile
pnpm --dir frontend dev
```

Open http://localhost:3000. In another development shell:

```sh
pnpm --dir frontend test
```

## Update the VM

```sh
export VM=root@YOUR_FLOATING_IP
nixos-rebuild switch --flake .#telephony --target-host "$VM" --accept-flake-config
```

## Deploy the frontend

Inside the development shell, log in with your GitHub username and a classic
personal access token with `write:packages` permission:

```sh
skopeo login --username YOUR_GITHUB_USERNAME ghcr.io
just deploy-frontend "$VM" ghcr.io/YOUR_LOWERCASE_GITHUB_USERNAME/cse356-frontend
```

This builds and pushes the image, then rolls out two frontend replicas. After the
first push, make the GitHub package public so the VM can pull it. Rerun deployment
if the rollout timed out. Allow inbound TCP 80 in the VM's security group.

```sh
BASE_URL=http://YOUR_FLOATING_IP pnpm --dir frontend test
```

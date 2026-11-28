# Staging environment

Staging is a second copy of the platform on Clanode, brought up on demand for load tests and for
checking candidate commits before production, and torn down afterward. This guide covers how to
bring it up.

The staging configuration lives on the `scale/staging-pr` branch, not on `main`. The relevant files
on that branch are:

- `flake/nixos/default.nix`: the `staging` environment (nodes, IPs, roles, platform settings)
- `flake/staging/`: builder, load generator, slot and deploy tooling
- `scripts/remote-build.sh` and `scripts/staging-secrets.sh`
- `ssh_config` and the `build`, `slot`, `staging-secrets` and `results-pull` Justfile recipes

## Machines

Every machine is NixOS from the OpenStack image (`just build-image`), deployed with colmena. The
private IPs are hard-coded in `flake/nixos/default.nix`, `flake/staging/build.nix` and `ssh_config`;
reuse them or update all three.

| VM             | Flavor      | Disk | IP         | Role                                                    |
| -------------- | ----------- | ---- | ---------- | ------------------------------------------------------- |
| staging-1      | Clanode 8G  | 64G  | 10.0.3.119 | k3s server, bootstrap node, SSH jump host (floating IP) |
| staging-2      | Clanode 4G  | 32G  | 10.0.1.10  | k3s server                                              |
| staging-3      | Clanode 4G  | 64G  | 10.0.0.200 | k3s server                                              |
| staging-4      | Clanode 16G | 64G  | 10.0.3.204 | k3s agent, SIP edge (named in `flake/staging/edge`)     |
| staging-5      | Clanode 16G | 64G  | 10.0.3.64  | k3s agent                                               |
| staging-build  | Clanode 8G  | 64G  | 10.0.0.33  | Nix builder, runs staging slots, holds the deploy key   |
| staging-build2 | Clanode 8G  | 64G  | 10.0.2.102 | Nix builder                                             |
| staging-load   | Clanode 16G | 64G  | 10.0.3.79  | SIPp load generator and fake DID/PSTN/Stripe vendor     |

Only staging-1 has a floating IP; every other host is reached through it with `ProxyJump`.

## State outside the configuration

The NixOS configuration covers everything except the steps below. Each must be done by hand on every
bring-up.

**Builders (staging-build, staging-build2)**

- `/etc/nix/nix.conf` needs `experimental-features = nix-command flakes` before the first switch.
  The builder configuration sets it afterwards.
- `/srv/pbx.git` is a bare repository that `scripts/remote-build.sh` pushes to, and `/srv/pbx-git`
  is a symlink to a `git` package in the Nix store, used as the receive-pack. Create both:

  ```sh
  git init --bare /srv/pbx.git
  ln -s "$(nix build --no-link --print-out-paths nixpkgs#git)" /srv/pbx-git
  ```

- `pbx-staging-deploy` deploys only `@staging-cluster` and staging-load. Deploy the builders
  themselves from a laptop with `colmena apply --on staging-build,staging-build2`.

**Deploy key (staging-build)**

colmena on staging-build reaches the other hosts with `/root/.ssh/pbx-staging`. Generate it there:

```sh
ssh-keygen -t ed25519 -f /root/.ssh/pbx-staging -N '' -C pbx-staging-deploy
```

Put the public key in `staging.authorizedKeys` in `flake/nixos/default.nix`, then deploy every
staging host once from a laptop so the key is authorized before staging-build deploys anything.

**Host keys (`flake/staging/build.nix`)**

staging-build trusts only the host keys pinned in `flake/staging/build.nix`. New VMs have new keys;
collect them with `ssh-keyscan` and update the file.

**Secrets (staging-build)**

`just staging-secrets` writes dummy Stripe, DIDWW and PSTN secrets to
`/root/.local/state/pbx-staging/` on staging-build. Deploys copy them to `/var/lib/pbx-platform/` on
staging-1. The fake vendor on staging-load accepts only these dummy credentials.

**OpenStack**

Create a port for each VM with the fixed IP from the table, and a floating IP on staging-1 with SSH
open.

Garage data, the k3s join token, Kubernetes volumes and the TLS certificates are recreated by the
configuration and need no backup.

## Bring-up order

1. Create the VMs and ports, then confirm `ssh -F ssh_config staging-<n>` works from a laptop on
   the `scale/staging-pr` branch.
2. Bootstrap the builders and the deploy key as above, and update the pinned host keys.
3. From the laptop, deploy the builders, then the cluster and staging-load once.
4. Run `just staging-secrets`.
5. Deploy future commits from a slot: `just slot <job> pbx-staging-deploy`.

Load-test results are written to `/srv/pbx-results/` on staging-build; `just results-pull` copies
them to `~/.local/state/pbx-staging/results/`.

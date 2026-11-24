# CI runner

CI uses a dedicated Ubuntu x86_64 VM on Clanode (8 cores) with the `runner` user. Two Actions
runners share the VM so independent jobs run concurrently: `pbx-clanode` in
`/home/runner/actions-runner` and `pbx-clanode-2` in `/home/runner/actions-runner-2`. Both carry the
`clanode` label.

NixOS VM tests require working nested virtualization and `/dev/kvm` inside the runner VM.

## Host prerequisites

Run setup as `runner`. Install the host tools and Docker:

```sh
sudo apt update
sudo apt install ca-certificates curl xz-utils git gh docker.io
sudo systemctl enable --now docker
sudo usermod -aG docker runner
```

Reconnect SSH to pick up the Docker group.

## Nix and KVM

Use the [official multi-user Nix installation](https://nixos.org/download/).

```sh
curl --fail --location https://nixos.org/nix/install -o /tmp/install-nix
sh /tmp/install-nix --daemon
```

Reconnect SSH and confirm `command -v nix` resolves to
`/nix/var/nix/profiles/default/bin/nix`.

Verify `/dev/kvm` exists. If it is missing, enable nested virtualization through the provider before
continuing. Configure access for the runner and Nix build users:

```sh
echo 'KERNEL=="kvm", GROUP="kvm", MODE="0666", OPTIONS+="static_node=kvm"' |
  sudo tee /etc/udev/rules.d/99-nix-installer-kvm.rules
sudo udevadm control --reload-rules
sudo udevadm trigger --name-match=kvm
ls -l /dev/kvm
```

This rule allows all local users to access KVM. It matches the Nix installer action's device setup.

Merge these settings into `/etc/nix/nix.conf`, preserving the installer's existing settings:

```ini
experimental-features = nix-command flakes
extra-system-features = kvm
extra-substituters = https://pbx.cachix.org
extra-trusted-public-keys = pbx.cachix.org-1:AG8JO+FDUzwhG+uBuBFYW+WEBzpDxU0Uy+Dpkw/Hih0=
max-jobs = 2
cores = 2
```

`max-jobs` and `cores` limit each `nix` invocation separately, not the daemon as a whole. With two
runners, the worst case is 2 runners x 2 jobs x 2 cores, which matches the VM's 8 cores. Recompute
these when changing the runner count or VM size.

```sh
sudo systemctl restart nix-daemon.service
nix config show system-features
```

The workflow expects Nix and KVM to be provisioned on the host. The Cachix action uses
`skipAddingSubstituter: true` because cache configuration is also managed on the host.

If configuring the cache through Cachix instead, run it from root's Nix-aware login environment:

```sh
sudo -i /home/runner/.nix-profile/bin/cachix use pbx
sudo systemctl restart nix-daemon.service
```

This command requires Cachix to be installed in the runner's profile.

## Register the runners

Each runner needs its own installation directory and name. The steps below set up `pbx-clanode` in
`~/actions-runner`; repeat them with `~/actions-runner-2` and `--name pbx-clanode-2` for the second
runner.

Download the Linux x64 archive from the [official Actions runner release](https://github.com/actions/runner/releases/latest).
Extract it into `/home/runner/actions-runner` and install its host dependencies:

```sh
cd ~/actions-runner
sudo ./bin/installdependencies.sh
```

Register using a PAT belonging to an account with repository administration access (i.e.,
"Administration: Read and write" for a repo-scoped fine-grained PAT).

```bash
read -rsp "GitHub PAT: " GH_TOKEN
echo
export GH_TOKEN
registration_token="$(
  gh api --method POST \
    repos/sadneo/cse356-pbx/actions/runners/registration-token \
    --jq .token
)"
unset GH_TOKEN

./config.sh \
  --unattended \
  --url https://github.com/sadneo/cse356-pbx \
  --token "$registration_token" \
  --name pbx-clanode \
  --labels clanode

unset registration_token
sudo ./svc.sh install runner
```

### Service PATH

The runner's `runsvc.sh` loads `PATH` from its installation directory's `.path` file. That saved value
takes precedence over a systemd `Environment=PATH` override. `config.sh` rewrites `.path` without
Nix, so set it explicitly after registering each runner:

```sh
cd ~/actions-runner
printf '%s\n' \
  '/home/runner/.nix-profile/bin:/nix/var/nix/profiles/default/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin' \
  > .path
sudo ./svc.sh start
```

Restart the runner service after changing `.path` or the runner user's group membership:

```sh
sudo ./svc.sh stop
sudo ./svc.sh start
```

## Playwright system dependencies

From a checkout of this repository, install browser system dependencies:

```sh
nix shell --accept-flake-config --inputs-from . \
  nixpkgs#nodejs_24 nixpkgs#pnpm \
  --command bash -c \
  'pnpm install --frozen-lockfile && pnpm exec playwright install-deps chromium'
```

[ci/integration.sh](../ci/integration.sh) downloads Chromium as the runner user on each run.
Reapply the host dependency installation when Playwright upgrades require different system
packages.

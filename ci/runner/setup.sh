#!/usr/bin/env bash
# Provisions the self-hosted CI runner VM described in doc/ci-runner.md.
#
# Run as the `runner` user (with sudo rights) from a checkout of this repository on a fresh
# Ubuntu x86_64 VM. Every step is idempotent, so the script can be rerun after a failure.
#
# Environment:
#   GH_TOKEN  PAT with "Administration: Read and write" on the repository. Prompted for if unset.
set -euo pipefail

repo=sadneo/cse356-pbx
label=clanode
# Name and installation directory of each runner, as name:directory pairs.
runners=(
  "pbx-clanode:$HOME/actions-runner"
  "pbx-clanode-2:$HOME/actions-runner-2"
)
nix=/nix/var/nix/profiles/default/bin/nix
service_path="$HOME/.nix-profile/bin:/nix/var/nix/profiles/default/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
checkout="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)"

step() { printf '\n==> %s\n' "$*"; }
die() {
  printf 'error: %s\n' "$*" >&2
  exit 1
}

preflight() {
  [[ $(id -un) == runner ]] || die "run this script as the runner user"
  [[ $(uname -m) == x86_64 ]] || die "the runner must be x86_64"
  grep -qx 'ID=ubuntu' /etc/os-release || die "this script supports Ubuntu only"
  [[ -e /dev/kvm ]] || die "/dev/kvm is missing; enable nested virtualization for this VM"
  [[ -f $checkout/flake.nix ]] || die "run this script from a checkout of $repo"
  sudo -v
}

read_token() {
  if [[ -z ${GH_TOKEN:-} ]]; then
    read -rsp "GitHub PAT: " GH_TOKEN
    echo
  fi
  export GH_TOKEN
}

install_packages() {
  step "Installing host packages and Docker"
  sudo apt-get update
  sudo apt-get install -y ca-certificates curl xz-utils git gh docker.io
  sudo systemctl enable --now docker
  sudo usermod -aG docker runner
}

install_nix() {
  if [[ -x $nix ]]; then
    step "Nix is already installed"
  else
    step "Installing multi-user Nix"
    local installer
    installer="$(mktemp)"
    curl --fail --location --silent --show-error https://nixos.org/nix/install -o "$installer"
    sh "$installer" --daemon --yes
    rm -f "$installer"
  fi
}

configure_kvm() {
  step "Granting KVM access to the runner and Nix build users"
  echo 'KERNEL=="kvm", GROUP="kvm", MODE="0666", OPTIONS+="static_node=kvm"' |
    sudo tee /etc/udev/rules.d/99-nix-installer-kvm.rules >/dev/null
  sudo udevadm control --reload-rules
  sudo udevadm trigger --name-match=kvm
}

configure_nix() {
  step "Configuring the Nix daemon"
  # Kept in a separate file so the installer's nix.conf is left as it is.
  # max-jobs and cores apply to each nix invocation: 2 runners x 2 jobs x 2 cores = 8 cores.
  sudo tee /etc/nix/pbx-runner.conf >/dev/null <<-'EOF'
		experimental-features = nix-command flakes
		extra-system-features = kvm
		extra-substituters = https://pbx.cachix.org
		extra-trusted-public-keys = pbx.cachix.org-1:AG8JO+FDUzwhG+uBuBFYW+WEBzpDxU0Uy+Dpkw/Hih0=
		max-jobs = 2
		cores = 2
	EOF
  local include='include /etc/nix/pbx-runner.conf'
  grep -qxF "$include" /etc/nix/nix.conf || echo "$include" | sudo tee -a /etc/nix/nix.conf >/dev/null
  sudo systemctl restart nix-daemon.service
  "$nix" config show system-features | grep -qw kvm || die "Nix does not report the kvm system feature"
}

# Prints the URL and SHA-256 of the latest Linux x64 runner archive.
latest_runner() {
  gh api repos/actions/runner/releases/latest --jq '
		.assets[]
		| select(.name | test("^actions-runner-linux-x64-[0-9.]+\\.tar\\.gz$"))
		| .browser_download_url, (.digest | ltrimstr("sha256:"))'
}

install_runner() {
  local name=$1 dir=$2
  if [[ -f $dir/.runner ]]; then
    step "Runner $name is already registered in $dir"
    return
  fi

  step "Installing runner $name in $dir"
  local url sha256 archive
  {
    read -r url
    read -r sha256
  } < <(latest_runner)
  [[ -n $url && $sha256 =~ ^[0-9a-f]{64}$ ]] || die "could not find the latest runner release"
  archive="$(mktemp)"
  curl --fail --location --silent --show-error "$url" -o "$archive"
  echo "$sha256  $archive" | sha256sum --check --quiet || die "runner archive checksum mismatch"
  mkdir -p "$dir"
  tar -xzf "$archive" -C "$dir"
  rm -f "$archive"

  cd "$dir"
  sudo ./bin/installdependencies.sh
  local registration_token
  registration_token="$(gh api --method POST "repos/$repo/actions/runners/registration-token" --jq .token)"
  # --replace takes over a stale registration with the same name.
  ./config.sh \
    --unattended \
    --replace \
    --url "https://github.com/$repo" \
    --token "$registration_token" \
    --name "$name" \
    --labels "$label"
  sudo ./svc.sh install runner
}

start_runner() {
  local name=$1 dir=$2
  step "Starting runner $name"
  cd "$dir"
  # runsvc.sh loads PATH from .path, and config.sh writes it without Nix.
  printf '%s\n' "$service_path" >.path
  # A restart also picks up the docker group added above.
  sudo ./svc.sh stop || true
  sudo ./svc.sh start
}

install_playwright_deps() {
  step "Installing Playwright system dependencies"
  cd "$checkout"
  "$nix" shell --accept-flake-config --inputs-from . nixpkgs#nodejs_24 nixpkgs#pnpm \
    --command bash -c 'pnpm install --frozen-lockfile && pnpm exec playwright install-deps chromium'
}

preflight
read_token
install_packages
install_nix
configure_kvm
configure_nix
for entry in "${runners[@]}"; do
  install_runner "${entry%%:*}" "${entry#*:}"
  start_runner "${entry%%:*}" "${entry#*:}"
done
unset GH_TOKEN
install_playwright_deps

step "Done. Check that both runners show as Idle under Settings > Actions > Runners."

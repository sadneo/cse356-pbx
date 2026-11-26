#!/usr/bin/env bash
set -euo pipefail
config="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)/ssh_config"

if [[ $# == 0 ]]; then
  echo "Usage: just build <command...>" >&2
  exit 2
fi
# An accident guard for argv; commands still have arbitrary shell access.
for argument in "$@"; do
  case "$argument" in
  *cluster-* | *@cluster* | *10.0.2.160* | *130.245.136.193* | *10.0.2.229* | \
    *10.0.3.224* | *10.0.0.78* | *10.0.1.153* | *10.0.0.100* | *130.245.136.47*)
    echo "Refusing production-looking build argument: $argument" >&2
    exit 2
    ;;
  esac
done
# The deploy key lives on staging-build, so staging access goes through the slot lock.
# shortcut: an argv check that any script can bypass; run builds as a user without the key if that matters.
if [[ ${1:-} != bash || ${2:-} != flake/staging/slot.sh ]]; then
  for argument in "$@"; do
    case "$argument" in
    *colmena* | *pbx-staging-* | *pbx-run-on* | *ssh*)
      echo "Refusing staging access outside a slot (use just slot): $argument" >&2
      exit 2
      ;;
    esac
  done
fi

slots=${BUILD_SLOTS:-1}
if [[ ! $slots =~ ^[123]$ ]]; then
  echo "BUILD_SLOTS must be 1, 2 or 3." >&2
  exit 2
fi
case ${BUILD_HOST:-} in
"" | staging-build | staging-build2) ;;
*)
  echo "BUILD_HOST must be staging-build or staging-build2." >&2
  exit 2
  ;;
esac
# Build the caller's checkout, which may be a worktree without this script.
cd -- "$(git rev-parse --show-toplevel)"
sha=$(git rev-parse HEAD)
if ! git diff --quiet HEAD; then
  echo "Building committed HEAD $sha; local edits are excluded." >&2
fi

# Reserve the first free slot; the holder process keeps it until the run starts.
# shortcut: a failed push leaves the reservation for up to 120 s, fine at this scale.
host=${BUILD_HOST:-}
reservation=0
reachable=()
hosts=(staging-build staging-build2)
for candidate in "${hosts[@]}"; do
  [[ -z $host ]] || break
  if ! reservation=$(
    ssh -F "$config" -o ForwardAgent=no -o ConnectTimeout=10 "$candidate" "bash -s -- $slots $sha" <<'PROBE'
set -euo pipefail
# A slot holds its commit lock for its whole run: report busy so another host is preferred.
if ! flock -n "/run/pbx-build.$2.lock" true; then
  exit
fi
for ((slot = 1; slot <= $1; slot++)); do
  exec 9>"/run/pbx-build.slot$slot"
  if flock -n 9; then
    setsid sleep 120 </dev/null >/dev/null 2>&1 &
    echo "$!"
    exit
  fi
done
PROBE
  ); then
    reservation=0
    continue
  fi
  reachable+=("$candidate")
  if [[ -n $reservation ]]; then
    host=$candidate
  else
    reservation=0
  fi
done
if [[ -z $host ]]; then
  # All busy: one SHA always waits on the same host.
  ((${#reachable[@]})) || reachable=("${hosts[@]}")
  host=${reachable[16#${sha:0:1} % ${#reachable[@]}]}
fi
echo "Building on $host." >&2

printf -v ssh_command 'ssh -F %q -o ForwardAgent=no' "$config"
# Lock before receive-pack advertises refs, including concurrent first use.
GIT_SSH_COMMAND="$ssh_command" git push \
  --receive-pack='flock /run/pbx-build.repo /srv/pbx-git/bin/git-receive-pack' \
  "$host:/srv/pbx.git" "$sha:refs/heads/build/$sha"

# SSH joins its command arguments into shell source; quote each for remote bash.
printf -v remote_command 'bash -s -- %q %q %q' "$sha" "$slots" "$reservation"
printf -v arguments ' %q' "$@"
ssh -F "$config" -o ForwardAgent=no "$host" "$remote_command$arguments" <<'REMOTE'
set -euo pipefail
sha=$1
slots=$2
reservation=$3
shift 3
if [[ $reservation != 0 && $(cat "/proc/$reservation/comm" 2>/dev/null) == sleep ]]; then
  kill "$reservation" || true
fi
export PATH="/srv/pbx-git/bin:$PATH"
export NIX_CONFIG='extra-experimental-features = nix-command flakes
max-jobs = 2
cores = 4
extra-substituters = https://pbx.cachix.org
extra-trusted-public-keys = pbx.cachix.org-1:AG8JO+FDUzwhG+uBuBFYW+WEBzpDxU0Uy+Dpkw/Hih0='

# Hold the SHA lock through install and command, including when slots differ.
exec 8>"/run/pbx-build.$sha.lock"
flock 8
# A staging slot waits on the staging lock in slot.sh, not behind builds for a build slot.
slot=staging
if [[ ${1:-} != bash || ${2:-} != flake/staging/slot.sh ]]; then
  while :; do
    for ((slot = 1; slot <= slots; slot++)); do
      exec 9>"/run/pbx-build.slot$slot"
      if flock -n 9; then
        break 2
      fi
    done
    sleep 1
  done
fi
mkdir -p /srv/wt
if [[ ! -e /srv/wt/$sha ]]; then
  flock /run/pbx-build.repo git --git-dir=/srv/pbx.git worktree add --detach "/srv/wt/$sha" "$sha"
fi
cd "/srv/wt/$sha"
actual=$(git rev-parse HEAD)
if [[ $actual != "$sha" ]]; then
  echo "Remote HEAD $actual differs from requested $sha." >&2
  exit 2
fi
if ! git diff --quiet HEAD; then
  echo "Remote worktree has tracked edits; use a clean committed revision." >&2
  exit 2
fi
printf 'Remote HEAD=%s slot=%s\n' "$actual" "$slot" >&2
ready=$(git rev-parse --git-path pbx-pnpm-ready)
nix develop --command bash -c '
  set -euo pipefail
  ready=$1
  shift
  if [[ ! -e $ready ]]; then
    pnpm install --frozen-lockfile --prefer-offline
    touch "$ready"
  fi
  "$@"
' bash "$ready" "$@"
REMOTE

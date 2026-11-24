#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."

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

# Keep one heavy job until measured memory headroom supports a second.
slots=${BUILD_SLOTS:-1}
if [[ ! $slots =~ ^[12]$ ]]; then
  echo "BUILD_SLOTS must be 1 or 2." >&2
  exit 2
fi
sha=$(git rev-parse HEAD)
if ! git diff --quiet HEAD; then
  echo "Building committed HEAD $sha; local edits are excluded." >&2
fi
printf -v ssh_command 'ssh -F %q -o ForwardAgent=no' "$PWD/ssh_config"
# Lock before receive-pack advertises refs, including concurrent first use.
GIT_SSH_COMMAND="$ssh_command" git push \
  --receive-pack='flock /run/pbx-build.repo /srv/pbx-git/bin/git-receive-pack' \
  staging-build:/srv/pbx.git "$sha:refs/heads/build/$sha"

# SSH joins its command arguments into shell source; quote each for remote bash.
printf -v remote_command 'bash -s -- %q %q' "$sha" "$slots"
printf -v arguments ' %q' "$@"
ssh -F "$PWD/ssh_config" -o ForwardAgent=no staging-build "$remote_command$arguments" <<'REMOTE'
set -euo pipefail
sha=$1
slots=$2
shift 2
export PATH="/srv/pbx-git/bin:$PATH"
export NIX_CONFIG='extra-experimental-features = nix-command flakes
max-jobs = 2
cores = 4
extra-substituters = https://pbx.cachix.org
extra-trusted-public-keys = pbx.cachix.org-1:AG8JO+FDUzwhG+uBuBFYW+WEBzpDxU0Uy+Dpkw/Hih0='

# Hold the SHA lock through install and command, including when slots differ.
exec 8>"/run/pbx-build.$sha.lock"
flock 8
while :; do
  for ((slot = 1; slot <= slots; slot++)); do
    exec 9>"/run/pbx-build.slot$slot"
    if flock -n 9; then
      break 2
    fi
  done
  sleep 1
done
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

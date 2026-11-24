#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."

temporary=$(mktemp -d)
trap 'rm -rf "$temporary"' EXIT
export PBX_TEST_LOG="$temporary/ssh.log"
export PBX_TEST_ARGS="$temporary/args"
export PBX_TEST_GIT
PBX_TEST_GIT=$(command -v git)
mkdir "$temporary/bin"
cat >"$temporary/bin/ssh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "$*" >>"$PBX_TEST_LOG"
cat >/dev/null
# Execute the real SSH command string with a stand-in for the remote bash.
bash() { printf '%s\0' "$@" >"$PBX_TEST_ARGS"; return "${PBX_TEST_EXIT:-0}"; }
eval "${!#}"
EOF
cat >"$temporary/bin/git" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
if [[ $1 == push ]]; then
  sha=$("$PBX_TEST_GIT" rev-parse HEAD)
  [[ $# == 4 && $2 == --receive-pack=/srv/pbx-git/bin/git-receive-pack &&
    $3 == staging-build:/srv/pbx.git && $4 == "$sha:refs/heads/build/$sha" ]]
  printf '%s\n' "$*" >>"$PBX_TEST_LOG"
else
  exec "$PBX_TEST_GIT" "$@"
fi
EOF
chmod +x "$temporary/bin/ssh" "$temporary/bin/git"
export PATH="$temporary/bin:$PATH"

reject() {
  local status=0
  : >"$PBX_TEST_LOG"
  just --quiet build "$@" >"$temporary/output" 2>&1 || status=$?
  if [[ $status != 2 || -s $PBX_TEST_LOG ]]; then
    cat "$temporary/output" >&2
    printf 'Expected exit 2 without SSH or transfer: %s (exit %s)\n' "$*" "$status" >&2
    exit 1
  fi
}

# Removing the accident guard must fail before the SSH stub can run.
for argument in cluster-1 x@cluster runner@10.0.1.153 \
  10.0.2.160 130.245.136.193 10.0.2.229 10.0.3.224 10.0.0.78 \
  10.0.1.153 10.0.0.100 130.245.136.47; do
  reject echo "prefix-$argument-suffix"
done
reject
BUILD_SLOTS=0 reject echo ok
BUILD_SLOTS=invalid reject echo ok

# Joining argv or interpolating it into shell source breaks this byte comparison.
# shellcheck disable=SC2016
just --quiet build printf '%s\n' 'two words' "single'quote" 'double"quote' \
  '$(touch /should-not-exist)' '' $'line\nbreak'
sha=$("$PBX_TEST_GIT" rev-parse HEAD)
# shellcheck disable=SC2016
printf '%s\0' -s -- "$sha" 1 printf '%s\n' 'two words' "single'quote" \
  'double"quote' '$(touch /should-not-exist)' '' $'line\nbreak' >"$temporary/expected"
cmp "$temporary/expected" "$PBX_TEST_ARGS"

status=0
PBX_TEST_EXIT=37 just --quiet build false >"$temporary/output" 2>&1 || status=$?
[[ $status == 37 ]]
printf 'PASS: no-SSH rejection, argv preservation, and failure exit status\n'

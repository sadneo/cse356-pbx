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
  sha=$("$PBX_TEST_GIT" -C "${PBX_TEST_SOURCE:-.}" rev-parse HEAD)
  [[ $# == 4 && $2 == --receive-pack=* &&
    $3 == staging-build:/srv/pbx.git && $4 == "$sha:refs/heads/build/$sha" ]]
  if [[ -n ${PBX_TEST_SOURCE:-} ]]; then
    receiver=${2#--receive-pack=}
    receiver=${receiver//\/srv\/pbx-git\/bin\/git-receive-pack/$PBX_TEST_GIT receive-pack}
    receiver=${receiver//\/run\/pbx-build.repo/$PBX_TEST_BARE.transfer.lock}
    exec "$PBX_TEST_GIT" -C "$PBX_TEST_SOURCE" push "--receive-pack=$receiver" \
      "$PBX_TEST_BARE" "$4"
  fi
  printf '%s\n' "$*" >>"$PBX_TEST_LOG"
else
  exec "$PBX_TEST_GIT" -C "${PBX_TEST_SOURCE:-.}" "$@"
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
printf '%s\0' -s -- "$sha" "${BUILD_SLOTS:-1}" printf '%s\n' 'two words' "single'quote" \
  'double"quote' '$(touch /should-not-exist)' '' $'line\nbreak' >"$temporary/expected"
cmp "$temporary/expected" "$PBX_TEST_ARGS"

status=0
PBX_TEST_EXIT=37 just --quiet build false >"$temporary/output" 2>&1 || status=$?
[[ $status == 37 ]]

# Slow ref creation so concurrent pushes both discover an absent ref without a lock.
export PBX_TEST_SOURCE="$temporary/source" PBX_TEST_BARE="$temporary/remote.git"
"$PBX_TEST_GIT" init --quiet "$PBX_TEST_SOURCE"
"$PBX_TEST_GIT" -C "$PBX_TEST_SOURCE" -c user.name=fixture -c user.email=fixture@example.test \
  commit --quiet --allow-empty -m cold-ref
"$PBX_TEST_GIT" init --quiet --bare "$PBX_TEST_BARE"
printf '#!/usr/bin/env bash\nsleep 1\n' >"$PBX_TEST_BARE/hooks/pre-receive"
chmod +x "$PBX_TEST_BARE/hooks/pre-receive"
just build true >"$temporary/cold-1.log" 2>&1 &
first=$!
just build true >"$temporary/cold-2.log" 2>&1 &
second=$!
status=0
wait "$first" || status=$?
wait "$second" || status=$?
if [[ $status != 0 ]]; then
  cat "$temporary/cold-1.log" "$temporary/cold-2.log" >&2
  exit "$status"
fi
sha=$("$PBX_TEST_GIT" -C "$PBX_TEST_SOURCE" rev-parse HEAD)
[[ $("$PBX_TEST_GIT" --git-dir="$PBX_TEST_BARE" rev-parse "refs/heads/build/$sha") == "$sha" ]]
printf 'PASS: no-SSH rejection, argv preservation, failure exit, and concurrent cold-ref transfer\n'

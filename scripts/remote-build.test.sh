#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."

temporary=$(mktemp -d)
cleanup() {
  if [[ -s $temporary/reserved ]]; then
    xargs kill <"$temporary/reserved" 2>/dev/null || true
  fi
  rm -rf "$temporary"
}
trap cleanup EXIT
export PBX_TEST_LOG="$temporary/ssh.log"
export PBX_TEST_ARGS="$temporary/args"
export PBX_TEST_RUN="$temporary/run"
export PBX_TEST_RESERVED="$temporary/reserved"
export PBX_TEST_GIT
PBX_TEST_GIT=$(command -v git)
mkdir "$temporary/bin"
cat >"$temporary/bin/ssh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
host=${*: -2:1}
if [[ $host == "${PBX_TEST_DOWN:-}" ]]; then
  exit 255
fi
printf '%s\n' "$*" >>"$PBX_TEST_LOG"
script=$(cat)
if [[ $script == *'setsid sleep'* ]]; then
  # Run the real probe against a per-host stand-in for /run.
  mkdir -p "$PBX_TEST_RUN/$host"
  bash() { command bash "$@" <<<"${script//\/run\//$PBX_TEST_RUN/$host/}"; }
else
  # Execute the real SSH command string with a stand-in for the remote bash.
  bash() {
    printf '%s\0' "$@" >"$PBX_TEST_ARGS"
    printf '%s\n' "$host" >"$PBX_TEST_ARGS.host"
    if [[ $5 != 0 ]]; then
      if [[ -n ${PBX_TEST_KEEP:-} ]]; then
        printf '%s\n' "$5" >>"$PBX_TEST_RESERVED"
      else
        kill "$5"
        tail --pid="$5" -f /dev/null
      fi
    fi
    return "${PBX_TEST_EXIT:-0}"
  }
fi
eval "${!#}"
EOF
cat >"$temporary/bin/git" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
if [[ $1 == push ]]; then
  sha=$("$PBX_TEST_GIT" -C "${PBX_TEST_SOURCE:-.}" rev-parse HEAD)
  [[ $# == 4 && $2 == --receive-pack=* &&
    $3 == staging-build*:/srv/pbx.git && $4 == "$sha:refs/heads/build/$sha" ]]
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
  BUILD_HOST=staging-build2 reject echo "prefix-$argument-suffix"
done
reject
BUILD_SLOTS=0 reject echo ok
BUILD_SLOTS=4 reject echo ok
BUILD_SLOTS=invalid reject echo ok
BUILD_HOST=cluster-1 reject echo ok
BUILD_HOST=staging-1 reject echo ok
BUILD_HOST=staging-build3 reject echo ok
# Staging access belongs inside a slot.
reject colmena apply --on staging-1
reject sh -c 'ssh staging-1 true'
reject pbx-staging-deploy
reject sh -c 'pbx-run-on staging-1 true'
reject bash flake/staging/other.sh 90m job pbx-staging-deploy

# Joining argv or interpolating it into shell source breaks this byte comparison.
# shellcheck disable=SC2016
just --quiet build printf '%s\n' 'two words' "single'quote" 'double"quote' \
  '$(touch /should-not-exist)' '' $'line\nbreak'
sha=$("$PBX_TEST_GIT" rev-parse HEAD)
# shellcheck disable=SC2016
printf '%s\0' -s -- "$sha" "${BUILD_SLOTS:-1}" printf '%s\n' 'two words' "single'quote" \
  'double"quote' '$(touch /should-not-exist)' '' $'line\nbreak' >"$temporary/expected"
head -z -n 4 "$PBX_TEST_ARGS" | cmp - <(head -z -n 4 "$temporary/expected")
tail -z -n +6 "$PBX_TEST_ARGS" | cmp - <(tail -z -n +5 "$temporary/expected")

: >"$PBX_TEST_LOG"
just --quiet build bash flake/staging/slot.sh 90m job pbx-staging-deploy
grep -q 'staging-build.*pbx-staging-deploy' "$PBX_TEST_LOG"

status=0
PBX_TEST_EXIT=37 just --quiet build false >"$temporary/output" 2>&1 || status=$?
[[ $status == 37 ]]

# A pinned host is used without probing, and only it receives the push.
: >"$PBX_TEST_LOG"
BUILD_HOST=staging-build2 BUILD_SLOTS=3 just --quiet build true
[[ $(<"$PBX_TEST_ARGS.host") == staging-build2 ]]
if grep -qv staging-build2 "$PBX_TEST_LOG"; then
  exit 1
fi
[[ $(grep -c '' "$PBX_TEST_LOG") == 2 ]]

# A reservation held by the first build sends the second to the other host.
: >"$PBX_TEST_LOG"
PBX_TEST_KEEP=1 BUILD_SLOTS=1 just --quiet build true
first=$(<"$PBX_TEST_ARGS.host")
PBX_TEST_KEEP=1 BUILD_SLOTS=1 just --quiet build true
second=$(<"$PBX_TEST_ARGS.host")
[[ $first == staging-build && $second == staging-build2 ]]
grep -q 'staging-build2:/srv/pbx.git' "$PBX_TEST_LOG"
[[ $(grep -c 'staging-build:/srv/pbx.git' "$PBX_TEST_LOG") == 1 ]]
# Both busy: wait on one host without a reservation.
PBX_TEST_KEEP=1 BUILD_SLOTS=1 just --quiet build true
[[ $(tail -z -n +5 "$PBX_TEST_ARGS" | head -z -n 1 | tr -d '\0') == 0 ]]
xargs kill <"$PBX_TEST_RESERVED"
: >"$PBX_TEST_RESERVED"
# Probes give up on an unreachable host.
probes=$(grep -E 'bash -s -- [123] [0-9a-f]{40}$' "$PBX_TEST_LOG")
if [[ -z $probes ]] || grep -qv 'ConnectTimeout=10' <<<"$probes"; then
  echo "Probe without ConnectTimeout" >&2
  exit 1
fi

# A slot holding this commit's lock sends a build of the same commit to the other host.
: >"$PBX_TEST_LOG"
mkdir -p "$PBX_TEST_RUN/staging-build"
flock -o "$PBX_TEST_RUN/staging-build/pbx-build.$sha.lock" sleep 30 &
holder=$!
while ! [[ -e $PBX_TEST_RUN/staging-build/pbx-build.$sha.lock ]]; do sleep 0.1; done
BUILD_SLOTS=1 just --quiet build true
[[ $(<"$PBX_TEST_ARGS.host") == staging-build2 ]]
kill "$holder"

# A held host still queues the build when the only other host is down.
hosts=(staging-build staging-build2)
hashed=${hosts[16#${sha:0:1} % 2]}
other=${hosts[1 - 16#${sha:0:1} % 2]}
mkdir -p "$PBX_TEST_RUN/$other"
flock -o "$PBX_TEST_RUN/$other/pbx-build.$sha.lock" sleep 30 &
holder=$!
while ! [[ -e $PBX_TEST_RUN/$other/pbx-build.$sha.lock ]]; do sleep 0.1; done
PBX_TEST_DOWN=$hashed BUILD_SLOTS=1 just --quiet build true
[[ $(<"$PBX_TEST_ARGS.host") == "$other" ]]
kill "$holder"

# Concurrent starts also spread across hosts.
for build in 1 2; do
  PBX_TEST_KEEP=1 PBX_TEST_ARGS="$temporary/args.$build" BUILD_SLOTS=1 \
    just --quiet build true >"$temporary/concurrent-$build.log" 2>&1 &
done
wait
sort "$temporary/args.1.host" "$temporary/args.2.host" | tr '\n' ' ' >"$temporary/hosts"
[[ $(<"$temporary/hosts") == 'staging-build staging-build2 ' ]]
xargs kill <"$PBX_TEST_RESERVED"
: >"$PBX_TEST_RESERVED"

# Another worktree builds its own HEAD with this checkout's wrapper and ssh_config.
other="$temporary/other"
"$PBX_TEST_GIT" init --quiet "$other"
"$PBX_TEST_GIT" -C "$other" -c user.name=fixture -c user.email=fixture@example.test \
  commit --quiet --allow-empty -m other
mkdir "$other/nested"
: >"$PBX_TEST_LOG"
(cd "$other/nested" && bash "$OLDPWD/scripts/remote-build.sh" true)
other_sha=$("$PBX_TEST_GIT" -C "$other" rev-parse HEAD)
[[ $(head -z -n 3 "$PBX_TEST_ARGS" | tail -z -n 1 | tr -d '\0') == "$other_sha" ]]
grep -q "build/$other_sha" "$PBX_TEST_LOG"
grep -q -- "-F $PWD/ssh_config" "$PBX_TEST_LOG"

# Slow ref creation so concurrent pushes both discover an absent ref without a lock.
export PBX_TEST_SOURCE="$temporary/source" PBX_TEST_BARE="$temporary/remote.git"
"$PBX_TEST_GIT" init --quiet "$PBX_TEST_SOURCE"
"$PBX_TEST_GIT" -C "$PBX_TEST_SOURCE" -c user.name=fixture -c user.email=fixture@example.test \
  commit --quiet --allow-empty -m cold-ref
"$PBX_TEST_GIT" init --quiet --bare "$PBX_TEST_BARE"
printf '#!/usr/bin/env bash\nsleep 1\n' >"$PBX_TEST_BARE/hooks/pre-receive"
chmod +x "$PBX_TEST_BARE/hooks/pre-receive"
BUILD_HOST=staging-build just build true >"$temporary/cold-1.log" 2>&1 &
first=$!
BUILD_HOST=staging-build just build true >"$temporary/cold-2.log" 2>&1 &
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
printf 'PASS: no-SSH rejection, host pin and spread, caller HEAD, argv preservation, failure exit, and concurrent cold-ref transfer\n'

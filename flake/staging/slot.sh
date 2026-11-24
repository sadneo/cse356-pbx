#!/usr/bin/env bash
# One staging slot: `just slot <job> <command...>` runs this inside the build wrapper's worktree.
set -euo pipefail

if (($# < 3)); then
  echo "Usage: slot.sh <max> <job> <command...>" >&2
  exit 2
fi
max=$1
job=$2
shift 2
if [[ ! -e /etc/pbx-staging-slot-host ]]; then
  echo "Staging slots run only on the slot host (staging-build)." >&2
  exit 2
fi
if [[ ! $job =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]]; then
  echo "Invalid slot name: $job" >&2
  exit 2
fi
if [[ ! $max =~ ^[0-9]+[smh]?$ ]]; then
  echo "PBX_SLOT_MAX must look like 90m: $max" >&2
  exit 2
fi

# pbx-run-on starts remote commands as pbx-slot-* units; none may outlive or predate a slot.
# Fails open so one dead node cannot block every slot, but says so; each host gets at most 30 s.
stop_remote_units() {
  local host pids=()
  for host in staging-1 staging-2 staging-3 staging-4 staging-5 staging-load; do
    (
      if ! timeout 30 ssh -o ConnectTimeout=5 -o ServerAliveInterval=5 -o ServerAliveCountMax=2 \
        "$host" "systemctl stop 'pbx-slot-*'" </dev/null >/dev/null 2>&1; then
        logger -t pbx-slot "Slot $job: could not stop pbx-slot-* units on $host."
        # This subshell, not the slot, takes a SIGPIPE if the connection is gone.
        echo "Warning: slot $job could not stop pbx-slot-* units on $host." >&2
      fi
    ) &
    pids+=("$!")
  done
  wait "${pids[@]}" || true
}

child=
waiter=
stop() {
  if [[ -n $child ]]; then
    kill -TERM -- "-$child" 2>/dev/null || true
    return
  fi
  # Not started yet: a signal during the lock wait or the start cleanup must not start the command.
  if [[ -n $waiter ]]; then
    kill "$waiter" 2>/dev/null || true
  fi
  exit 143
}
trap stop TERM INT HUP

# Stop the slot, also while it waits for the lock, when the SSH session that started it ends.
session=$$
while ((session > 1)) && [[ $(ps -o comm= -p "$session") != sshd-session ]]; do
  session=$(ps -o ppid= -p "$session" | tr -d ' ')
done
if ((session > 1)); then
  slot=$$
  (
    exec 8>&- 9>&-
    while kill -0 "$slot" 2>/dev/null; do
      if ! kill -0 "$session" 2>/dev/null; then
        kill -TERM "$slot"
        logger -t pbx-slot "Connection lost; stopped slot $job."
        break
      fi
      sleep 5
    done
  ) </dev/null >/dev/null 2>&1 &
fi

exec 7>/run/pbx-staging.lock
if ! flock -n 7; then
  echo "Waiting for the staging lock (held by: $(cat /run/pbx-staging.owner 2>/dev/null))." >&2
  # The lock belongs to the shared open file, so it outlives this flock process.
  flock 7 &
  waiter=$!
  wait "$waiter"
  waiter=
fi
commit=$(git rev-parse HEAD)
echo "$job $commit $(date -u +%FT%TZ)" >/run/pbx-staging.owner
echo "Slot $job on $commit, limit $max." >&2
export PBX_SLOT=$job PBX_SLOT_COMMIT=$commit PATH="$PWD/flake/staging/bin:$PATH"
stop_remote_units

# Own process group, so the time limit and a lost connection also stop background samplers.
setsid timeout --kill-after=1m "$max" "$@" &
child=$!
status=0
wait "$child" || status=$?
stop
stop_remote_units
if ((status == 124 || status == 137)); then
  echo "Slot $job exceeded $max." >&2
fi
exit "$status"

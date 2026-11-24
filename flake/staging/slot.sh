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

exec 7>/run/pbx-staging.lock
if ! flock -n 7; then
  echo "Waiting for the staging lock (held by: $(cat /run/pbx-staging.owner 2>/dev/null))." >&2
  flock 7
fi
commit=$(git rev-parse HEAD)
echo "$job $commit $(date -u +%FT%TZ)" >/run/pbx-staging.owner
echo "Slot $job on $commit, limit $max." >&2
export PBX_SLOT=$job PBX_SLOT_COMMIT=$commit PATH="$PWD/flake/staging/bin:$PATH"

# Own process group, so the time limit and a lost connection also stop background samplers.
setsid timeout --kill-after=1m "$max" "$@" &
child=$!

session=$$
while ((session > 1)) && [[ $(ps -o comm= -p "$session") != sshd-session ]]; do
  session=$(ps -o ppid= -p "$session" | tr -d ' ')
done
if ((session > 1)); then
  (
    exec 7>&-
    while kill -0 "$child" 2>/dev/null; do
      if ! kill -0 "$session" 2>/dev/null; then
        # Kill before logging: stderr may be the closed connection.
        kill -TERM -- "-$child"
        logger -t pbx-slot "Connection lost; stopped slot $job."
        break
      fi
      sleep 5
    done
  ) &
fi

status=0
wait "$child" || status=$?
if ((status == 124 || status == 137)); then
  echo "Slot $job exceeded $max." >&2
fi
exit "$status"

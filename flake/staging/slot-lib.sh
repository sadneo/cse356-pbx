# shellcheck shell=bash
# Sourced by the helpers in flake/staging/bin.

# Sets slot_job and slot_commit from the slot that holds the staging lock.
require_slot() {
  if [[ -z ${PBX_SLOT:-} ]]; then
    echo "Refusing: run this inside a staging slot (just slot)." >&2
    exit 2
  fi
  # PBX_SLOT is forgeable and callers like Python's subprocess close inherited descriptors, so
  # look for an ancestor whose open file description holds the lock (shown in its fdinfo).
  local major minor inode key pid=$$ stat
  if read -r major minor inode < <(stat -c '%Hd %Ld %i' /run/pbx-staging.lock 2>/dev/null); then
    printf -v key '%02x:%02x:%s' "$major" "$minor" "$inode"
    while ((pid > 1)); do
      if grep -qs "FLOCK .* $key " "/proc/$pid/fdinfo/"*; then
        # shellcheck disable=SC2034 # used by the helpers
        read -r slot_job slot_commit _ </run/pbx-staging.owner
        return
      fi
      stat=$(<"/proc/$pid/stat")
      stat=${stat##*) }
      read -r _ pid _ <<<"$stat"
    done
  fi
  echo "Refusing: this process does not hold the staging lock." >&2
  exit 2
}

# An accident guard for argv, matching scripts/remote-build.sh.
refuse_production() {
  local argument
  for argument; do
    case "$argument" in
    *cluster-* | *@cluster* | *10.0.2.160* | *130.245.136.193* | *10.0.2.229* | \
      *10.0.3.224* | *10.0.0.78* | *10.0.1.153* | *10.0.0.100* | *130.245.136.47*)
      echo "Refusing production-looking argument: $argument" >&2
      exit 2
      ;;
    esac
  done
}

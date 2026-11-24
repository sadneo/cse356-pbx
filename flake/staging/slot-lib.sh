# shellcheck shell=bash
# Sourced by the helpers in flake/staging/bin.

require_slot() {
  if [[ -z ${PBX_SLOT:-} || -z ${PBX_SLOT_COMMIT:-} ]]; then
    echo "Refusing: run this inside a staging slot (just slot)." >&2
    exit 2
  fi
  # PBX_SLOT alone is forgeable; the slot's inherited lock descriptor is not.
  if [[ $(readlink /proc/self/fd/7 2>/dev/null) != /run/pbx-staging.lock ]] ||
    flock -n /run/pbx-staging.lock true || ! flock -n 7; then
    echo "Refusing: this process does not hold the staging lock." >&2
    exit 2
  fi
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

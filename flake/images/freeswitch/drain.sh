# shellcheck shell=bash
# Stops FreeSWITCH from taking new calls, then waits until its last channel ends. Calls in progress
# keep placing their own legs. Kamailio sees the refusals and sends new calls to other instances.
password=${FS_EVENT_SOCKET_PASSWORD:-}
if [[ -z $password && -n ${FS_EVENT_SOCKET_PASSWORD_FILE:-} ]]; then
  password=$(<"$FS_EVENT_SOCKET_PASSWORD_FILE")
fi
interval=${FS_DRAIN_INTERVAL:-5}

fs() {
  fs_cli --password="$password" --execute="$1"
}

# A FreeSWITCH that no longer answers has nothing left to drain.
fs 'fsctl pause inbound' >/dev/null || exit 0
while count=$(fs 'show channels count'); do
  # The reply is "<n> total."
  count=${count//[^0-9]/}
  echo "FreeSWITCH draining: ${count:-unknown} channels"
  if [[ $count == 0 ]]; then
    exit 0
  fi
  sleep "$interval"
done

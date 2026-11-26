# shellcheck shell=bash
# The pod's preStop hook. Stops FreeSWITCH taking new inbound calls, so it answers Kamailio's probes
# and new INVITEs with 503, then waits until every channel has ended. The pod's termination grace
# period bounds the wait.
password=${FS_EVENT_SOCKET_PASSWORD-}
if [[ -n ${FS_EVENT_SOCKET_PASSWORD_FILE-} ]]; then
  password=$(<"$FS_EVENT_SOCKET_PASSWORD_FILE")
fi
cli() {
  fs_cli --password="$password" --execute="$1" 2>&1 || true
}

until [[ $(cli "fsctl pause inbound") == *+OK* ]]; do
  sleep 1
done
echo "Paused new inbound calls"
# Only an explicit zero ends the wait; a failed query counts as calls still up.
while :; do
  count=$(cli "show channels count")
  count=${count//[[:space:]]/}
  if [[ $count == 0total. ]]; then
    break
  fi
  sleep 1
done
echo "Every channel has ended"

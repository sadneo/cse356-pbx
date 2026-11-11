# shellcheck shell=bash
export LC_ALL=C
umask 077

if [[ -n ${FS_EVENT_SOCKET_PASSWORD:-} && -n ${FS_EVENT_SOCKET_PASSWORD_FILE:-} ]]; then
  echo 'Set only one event-socket password source' >&2
  exit 1
fi
if [[ -n ${FS_EVENT_SOCKET_PASSWORD_FILE:-} ]]; then
  FS_EVENT_SOCKET_PASSWORD=$(<"$FS_EVENT_SOCKET_PASSWORD_FILE")
fi

: "${SIP_REALM:?SIP_REALM is required}"
: "${FS_SIP_IP:?FS_SIP_IP is required}"
: "${FS_XML_CURL_URL:?FS_XML_CURL_URL is required}"
: "${FS_EVENT_SOCKET_PASSWORD:?FS_EVENT_SOCKET_PASSWORD or FS_EVENT_SOCKET_PASSWORD_FILE is required}"

FS_RTP_IP=${FS_RTP_IP:-$FS_SIP_IP}
FS_EXTERNAL_SIP_IP=${FS_EXTERNAL_SIP_IP:-$FS_SIP_IP}
FS_EXTERNAL_RTP_IP=${FS_EXTERNAL_RTP_IP:-$FS_RTP_IP}

for name in SIP_REALM FS_SIP_IP FS_RTP_IP FS_EXTERNAL_SIP_IP FS_EXTERNAL_RTP_IP FS_XML_CURL_URL FS_EVENT_SOCKET_PASSWORD; do
  value=${!name}
  if [[ $value == *'$'* || $value == *[![:print:]]* ]]; then
    echo "$name must contain printable ASCII without dollar expressions" >&2
    exit 1
  fi
  # env-set stores values verbatim; expansion into XML attributes needs entity escaping.
  value=${value//&/\&amp;}
  value=${value//</\&lt;}
  value=${value//>/\&gt;}
  value=${value//\"/\&quot;}
  value=${value//\'/\&apos;}
  export "$name=$value"
done

exec "$@"

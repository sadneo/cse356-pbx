# shellcheck shell=bash
export LC_ALL=C
umask 077

for name in FS_EVENT_SOCKET_PASSWORD FS_XML_CURL_PASSWORD; do
  file_name=${name}_FILE
  if [[ -n ${!name:-} && -n ${!file_name:-} ]]; then
    echo "Set only one password source for $name" >&2
    exit 1
  fi
  if [[ -n ${!file_name:-} ]]; then
    printf -v "$name" '%s' "$(<"${!file_name}")"
  fi
  if [[ -z ${!name:-} ]]; then
    echo "$name or $file_name is required" >&2
    exit 1
  fi
done

: "${SIP_REALM:?SIP_REALM is required}"
: "${FS_SIP_IP:?FS_SIP_IP is required}"
: "${FS_XML_CURL_URL:?FS_XML_CURL_URL is required}"

FS_SIP_PORT=${FS_SIP_PORT:-5060}
if [[ ! $FS_SIP_PORT =~ ^[0-9]{1,5}$ ]]; then
  echo "FS_SIP_PORT must be a port number" >&2
  exit 1
fi
FS_RTP_IP=${FS_RTP_IP:-$FS_SIP_IP}
FS_EXTERNAL_SIP_IP=${FS_EXTERNAL_SIP_IP:-$FS_SIP_IP}
FS_EXTERNAL_RTP_IP=${FS_EXTERNAL_RTP_IP:-$FS_RTP_IP}

for name in SIP_REALM FS_SIP_IP FS_SIP_PORT FS_RTP_IP FS_EXTERNAL_SIP_IP FS_EXTERNAL_RTP_IP FS_XML_CURL_URL FS_EVENT_SOCKET_PASSWORD FS_XML_CURL_PASSWORD; do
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

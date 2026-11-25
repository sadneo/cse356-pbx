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
# CDRs go to Telephony next to its XML callback unless set explicitly.
FS_CDR_URL=${FS_CDR_URL:-${FS_XML_CURL_URL%/xml}/cdr}
# The image sets these to its bundled prompts and hold music.
FS_SOUND_PREFIX=${FS_SOUND_PREFIX:-}
FS_MUSIC_DIR=${FS_MUSIC_DIR:-}

FS_SIP_PORT=${FS_SIP_PORT:-5060}
if [[ ! $FS_SIP_PORT =~ ^[0-9]{1,5}$ ]]; then
  echo "FS_SIP_PORT must be a port number" >&2
  exit 1
fi
FS_RTP_IP=${FS_RTP_IP:-$FS_SIP_IP}
# Kamailio hands calls over from this address and trusts placed legs that carry the token.
FS_KAMAILIO_IP=${FS_KAMAILIO_IP:-127.0.0.1}
FS_TRUNK_TOKEN=${FS_TRUNK_TOKEN:-}
FS_EXTERNAL_SIP_IP=${FS_EXTERNAL_SIP_IP:-$FS_SIP_IP}
FS_EXTERNAL_RTP_IP=${FS_EXTERNAL_RTP_IP:-$FS_RTP_IP}
# Optional Homer capture server, as IPv4:port; the internal profile mirrors its SIP there as HEPv3.
FS_HEP_ADDRESS=${FS_HEP_ADDRESS:-}
if [[ -n $FS_HEP_ADDRESS && ! $FS_HEP_ADDRESS =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+:[0-9]{1,5}$ ]]; then
  echo "FS_HEP_ADDRESS must be an IPv4 address and port" >&2
  exit 1
fi
export FS_CAPTURE_SERVER=${FS_HEP_ADDRESS:+"udp:$FS_HEP_ADDRESS;hep=3;capture_id=2"}
FS_SIP_CAPTURE=${FS_HEP_ADDRESS:+yes}
export FS_SIP_CAPTURE=${FS_SIP_CAPTURE:-no}

for name in SIP_REALM FS_SIP_IP FS_SIP_PORT FS_RTP_IP FS_EXTERNAL_SIP_IP FS_EXTERNAL_RTP_IP FS_XML_CURL_URL FS_CDR_URL FS_KAMAILIO_IP FS_TRUNK_TOKEN FS_EVENT_SOCKET_PASSWORD FS_XML_CURL_PASSWORD FS_SOUND_PREFIX FS_MUSIC_DIR FS_CAPTURE_SERVER FS_SIP_CAPTURE; do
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

# Recordings, voicemail, and undelivered CDRs wait here for Telephony's uploader. Without a
# mounted spool the image's read-only copy stays in place and nothing is recorded.
if [[ -w /var/spool/pbx ]]; then
  mkdir -p /var/spool/pbx/recordings /var/spool/pbx/voicemail-messages /var/spool/pbx/cdr
fi

exec "$@"

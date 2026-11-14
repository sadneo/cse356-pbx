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

# PSTN vendor digest credentials. Without them FreeSWITCH still runs, but vendors refuse its calls.
for name in FS_US_VENDOR_USERNAME FS_US_VENDOR_PASSWORD FS_INTL_VENDOR_USERNAME FS_INTL_VENDOR_PASSWORD; do
  file_name=${name}_FILE
  if [[ -n ${!name:-} && -n ${!file_name:-} ]]; then
    echo "Set only one source for $name" >&2
    exit 1
  fi
  if [[ -n ${!file_name:-} && -r ${!file_name} ]]; then
    printf -v "$name" '%s' "$(<"${!file_name}")"
  fi
  if [[ -z ${!name:-} ]]; then
    echo "$name is not set; outbound calls through that vendor will fail" >&2
    printf -v "$name" '%s' ""
  fi
done
FS_US_VENDOR=${FS_US_VENDOR:-us-vendor.cse356.compas.cs.stonybrook.edu:5060}
FS_INTL_VENDOR=${FS_INTL_VENDOR:-intl-vendor.cse356.compas.cs.stonybrook.edu:5060}

: "${SIP_REALM:?SIP_REALM is required}"
: "${FS_SIP_IP:?FS_SIP_IP is required}"
: "${FS_XML_CURL_URL:?FS_XML_CURL_URL is required}"
# CDRs go to Telephony next to its XML callback unless set explicitly.
FS_CDR_URL=${FS_CDR_URL:-${FS_XML_CURL_URL%/xml}/cdr}
# The image sets this to its bundled prompts.
FS_SOUND_PREFIX=${FS_SOUND_PREFIX:-}

FS_SIP_PORT=${FS_SIP_PORT:-5060}
if [[ ! $FS_SIP_PORT =~ ^[0-9]{1,5}$ ]]; then
  echo "FS_SIP_PORT must be a port number" >&2
  exit 1
fi
FS_RTP_IP=${FS_RTP_IP:-$FS_SIP_IP}
FS_EXTERNAL_SIP_IP=${FS_EXTERNAL_SIP_IP:-$FS_SIP_IP}
FS_EXTERNAL_RTP_IP=${FS_EXTERNAL_RTP_IP:-$FS_RTP_IP}

for name in SIP_REALM FS_SIP_IP FS_SIP_PORT FS_RTP_IP FS_EXTERNAL_SIP_IP FS_EXTERNAL_RTP_IP FS_XML_CURL_URL FS_CDR_URL FS_EVENT_SOCKET_PASSWORD FS_XML_CURL_PASSWORD FS_SOUND_PREFIX FS_US_VENDOR FS_INTL_VENDOR FS_US_VENDOR_USERNAME FS_US_VENDOR_PASSWORD FS_INTL_VENDOR_USERNAME FS_INTL_VENDOR_PASSWORD; do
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

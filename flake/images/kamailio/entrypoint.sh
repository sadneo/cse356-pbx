# shellcheck shell=bash
: "${KAM_DATABASE_URL:?KAM_DATABASE_URL is required}"
: "${PGPASSWORD:?PGPASSWORD is required}"
if [[ ! $KAM_DATABASE_URL =~ ^postgres://[a-zA-Z0-9_.~%:/@?=\&+-]+$ ]]; then
  echo "KAM_DATABASE_URL must be a postgres URI with URL-encoded credentials" >&2
  exit 1
fi
if [[ ${1:-} == --migrate ]]; then
  exec psql "$KAM_DATABASE_URL" -X -v ON_ERROR_STOP=1 -f /etc/pbx-kamailio/bootstrap.sql
fi

: "${SIP_REALM:?SIP_REALM is required}"
: "${PUBLIC_ORIGIN:?PUBLIC_ORIGIN is required}"
: "${KAM_SIP_IP:?KAM_SIP_IP is required}"
: "${KAM_PUBLIC_IP:?KAM_PUBLIC_IP is required}"
: "${KAM_DID_IPS:?KAM_DID_IPS is required}"
: "${KAM_FREESWITCH_IPS:?KAM_FREESWITCH_IPS is required}"
: "${KAM_TRUNK_TOKEN:?KAM_TRUNK_TOKEN is required}"
: "${TELEPHONY_URL:?TELEPHONY_URL is required}"
: "${INTERNAL_TOKEN:?INTERNAL_TOKEN is required}"
: "${PSTN_US_HOST:?PSTN_US_HOST is required}"
: "${PSTN_INTL_HOST:?PSTN_INTL_HOST is required}"
# Vendor credentials may be absent; outbound calls then fail at the vendor's challenge.
export PSTN_US_USERNAME="${PSTN_US_USERNAME-}" PSTN_US_PASSWORD="${PSTN_US_PASSWORD-}"
export PSTN_INTL_USERNAME="${PSTN_INTL_USERNAME-}" PSTN_INTL_PASSWORD="${PSTN_INTL_PASSWORD-}"

export KAM_NODE_IP="${KAM_NODE_IP:-$KAM_SIP_IP}"
# RTPEngine instances Kamailio spreads calls across, each optionally `=<weight>` (default 1).
export KAM_RTPENGINE_IPS="${KAM_RTPENGINE_IPS:-127.0.0.1}"

# Values become native Kamailio preprocessor definitions, rather than shell templates.
for name in KAM_SIP_IP KAM_PUBLIC_IP KAM_NODE_IP; do
  if [[ ! ${!name} =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    echo "$name must be an IPv4 address" >&2
    exit 1
  fi
done
for name in KAM_DID_IPS KAM_FREESWITCH_IPS; do
  if [[ ! ${!name} =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+(,[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+)*$ ]]; then
    echo "$name must be a comma-separated list of IPv4 addresses" >&2
    exit 1
  fi
done
# A comma-separated list of addresses becomes one anchored regex, with dots matched literally.
did_re="${KAM_DID_IPS//./[.]}"
export KAM_DID_RE="^(${did_re//,/|})\$"
if [[ ! $KAM_RTPENGINE_IPS =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+(=[1-9][0-9]*)?(,[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+(=[1-9][0-9]*)?)*$ ]]; then
  echo "KAM_RTPENGINE_IPS must be a comma-separated list of IPv4 addresses, each optionally =<weight>" >&2
  exit 1
fi
rtpengine_sock=""
for address in ${KAM_RTPENGINE_IPS//,/ }; do
  weight=""
  [[ $address == *=* ]] && weight="=${address#*=}"
  rtpengine_sock+="${rtpengine_sock:+ }udp:${address%%=*}:2223${weight}"
done
export KAM_RTPENGINE_SOCK="$rtpengine_sock"
if [[ ! $SIP_REALM =~ ^[a-zA-Z0-9][a-zA-Z0-9.-]*$ || ! $PUBLIC_ORIGIN =~ ^https://[a-zA-Z0-9][a-zA-Z0-9.:-]*$ ]]; then
  echo "SIP_REALM and PUBLIC_ORIGIN must be a hostname and an HTTPS origin" >&2
  exit 1
fi
# Optional Homer capture server, as IPv4:port. siptrace resolves it once at startup.
if [[ -n ${KAM_HEP_ADDRESS:-} ]]; then
  if [[ ! $KAM_HEP_ADDRESS =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+:[0-9]{1,5}$ ]]; then
    echo "KAM_HEP_ADDRESS must be an IPv4 address and port" >&2
    exit 1
  fi
  export KAM_HEP_URI="sip:${KAM_HEP_ADDRESS}"
  set -- "$@" -A WITH_HEP
fi
# Edge nodes share a /16, so the low 16 bits of the node address tell their dialog ids apart.
IFS=. read -r _ _ octet3 octet4 <<<"$KAM_NODE_IP"
export KAM_DIALOG_ID=$((10#$octet3 * 256 + 10#$octet4))
export KAM_DIALOG_DB_MODE="${KAM_DIALOG_DB_MODE:-2}"
if [[ $KAM_DIALOG_DB_MODE != [12] ]]; then
  echo "KAM_DIALOG_DB_MODE must be 1 (realtime) or 2 (delayed)" >&2
  exit 1
fi
# A single node is its own DMQ peer.
export KAM_DMQ_SERVER="sip:${KAM_NODE_IP}:5090"
export KAM_DMQ_NOTIFY="${KAM_DMQ_NOTIFY:-$KAM_DMQ_SERVER}"
for file in /secrets/tls/tls.crt /secrets/tls/tls.key; do
  if [[ ! -r $file || ! -s $file ]]; then
    echo "A readable TLS certificate and key are required" >&2
    exit 1
  fi
done

# Call records the database missed wait here for Telephony's spool uploader.
if ! mkdir -p /var/spool/pbx/kamailio-cdr; then
  echo "A writable /var/spool/pbx is required" >&2
  exit 1
fi

# Every FreeSWITCH instance starts inactive; Kamailio's OPTIONS probes mark those that answer
# active (dispatcher flags: 1 inactive, 8 probing). Call-load dispatching counts calls per duid.
: >/run/kamailio/dispatcher.list
for address in ${KAM_FREESWITCH_IPS//,/ }; do
  echo "1 sip:${address}:5080 9 0 duid=${address}" >>/run/kamailio/dispatcher.list
done

exec "$@"

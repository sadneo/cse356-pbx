# shellcheck shell=bash
: "${SIP_REALM:?SIP_REALM is required}"
: "${PUBLIC_ORIGIN:?PUBLIC_ORIGIN is required}"
: "${KAM_SIP_IP:?KAM_SIP_IP is required}"
: "${KAM_PUBLIC_IP:?KAM_PUBLIC_IP is required}"

# Values become native Kamailio preprocessor definitions, rather than shell templates.
for name in KAM_SIP_IP KAM_PUBLIC_IP; do
  if [[ ! ${!name} =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    echo "$name must be an IPv4 address" >&2
    exit 1
  fi
done
if [[ ! $SIP_REALM =~ ^[a-zA-Z0-9][a-zA-Z0-9.-]*$ || ! $PUBLIC_ORIGIN =~ ^https://[a-zA-Z0-9][a-zA-Z0-9.:-]*$ ]]; then
  echo "SIP_REALM and PUBLIC_ORIGIN must be a hostname and an HTTPS origin" >&2
  exit 1
fi
for file in /secrets/tls/tls.crt /secrets/tls/tls.key; do
  if [[ ! -r $file || ! -s $file ]]; then
    echo "A readable TLS certificate and key are required" >&2
    exit 1
  fi
done

exec "$@"

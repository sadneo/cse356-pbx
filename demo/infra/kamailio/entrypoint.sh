#!/bin/sh
# Kamailio entrypoint.
#
#   1. Fill defaults and render kamailio.cfg from its template.
#   2. Create a self-signed TLS certificate for WSS when none is mounted (development only).
#   3. Wait until the database objects created by the migration exist.
#   4. Validate the rendered config and start Kamailio in the foreground.
set -eu

CFG_DIR=/etc/kamailio
CERT_DIR="${CFG_DIR}/certs"

: "${KAMAILIO_DB_URL:?KAMAILIO_DB_URL must be set}"
: "${KAMAILIO_BIND_IP:?KAMAILIO_BIND_IP must be set}"
: "${KAMAILIO_ADVERTISE_IP:=${KAMAILIO_BIND_IP}}"
: "${KAMAILIO_SIP_PORT:=5060}"
: "${KAMAILIO_WS_PORT:=8080}"
: "${KAMAILIO_WSS_PORT:=8443}"
: "${KAMAILIO_INTERNAL_PORT:=5070}"
: "${KAMAILIO_LAN_PORT:=5061}"
: "${KAMAILIO_LOG_LEVEL:=2}"
: "${RTPENGINE_SOCKET:?RTPENGINE_SOCKET must be set (for example udp:172.28.0.21:2223)}"
: "${KAMAILIO_USRLOC_DB_MODE:=2}"
: "${KAMAILIO_TLS_HOSTNAMES:=localhost}"
: "${KAMAILIO_DB_WAIT_SECONDS:=120}"
export KAMAILIO_DB_URL KAMAILIO_BIND_IP KAMAILIO_ADVERTISE_IP KAMAILIO_SIP_PORT \
  KAMAILIO_WS_PORT KAMAILIO_WSS_PORT KAMAILIO_INTERNAL_PORT KAMAILIO_LAN_PORT RTPENGINE_SOCKET \
  KAMAILIO_LOG_LEVEL KAMAILIO_USRLOC_DB_MODE

# Only these variables are substituted; Kamailio's own $var(...) / $avp(...) syntax stays intact.
SUBST_VARS='${KAMAILIO_DB_URL} ${KAMAILIO_BIND_IP} ${KAMAILIO_ADVERTISE_IP} ${KAMAILIO_SIP_PORT} ${KAMAILIO_WS_PORT} ${KAMAILIO_WSS_PORT} ${KAMAILIO_INTERNAL_PORT} ${KAMAILIO_LAN_PORT} ${RTPENGINE_SOCKET} ${KAMAILIO_LOG_LEVEL} ${KAMAILIO_USRLOC_DB_MODE}'

envsubst "${SUBST_VARS}" < "${CFG_DIR}/kamailio.cfg.tmpl" > "${CFG_DIR}/kamailio.cfg"

# --- TLS certificate (self-signed, development only) -------------------------------------------
if [ ! -s "${CERT_DIR}/cert.pem" ] || [ ! -s "${CERT_DIR}/key.pem" ]; then
  san=""
  old_ifs="$IFS"
  IFS=','
  for host in ${KAMAILIO_TLS_HOSTNAMES}; do
    host="$(echo "${host}" | tr -d ' ')"
    [ -n "${host}" ] || continue
    if echo "${host}" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$'; then
      san="${san}${san:+,}IP:${host}"
    else
      san="${san}${san:+,}DNS:${host}"
    fi
  done
  IFS="$old_ifs"
  san="${san}${san:+,}IP:${KAMAILIO_ADVERTISE_IP}"

  echo "kamailio: generating a self-signed certificate (${san})"
  openssl req -x509 -newkey rsa:2048 -nodes -days 3650 \
    -subj "/CN=pbx-demo-sip-edge" \
    -addext "subjectAltName=${san}" \
    -keyout "${CERT_DIR}/key.pem" -out "${CERT_DIR}/cert.pem" 2>/dev/null
  chmod 600 "${CERT_DIR}/key.pem"
fi

# --- Wait for the database objects --------------------------------------------------------------
echo "kamailio: waiting for the database schema (run the database migration if this takes long)"
waited=0
while :; do
  ready="$(psql "${KAMAILIO_DB_URL}" -tAc \
    "SELECT count(*) FROM version WHERE table_name IN ('subscriber','dispatcher','address','location')" \
    2>/dev/null || true)"
  if [ "${ready}" = "4" ]; then
    break
  fi
  waited=$((waited + 2))
  if [ "${waited}" -ge "${KAMAILIO_DB_WAIT_SECONDS}" ]; then
    echo "kamailio: the database schema is not ready after ${KAMAILIO_DB_WAIT_SECONDS}s" >&2
    exit 1
  fi
  sleep 2
done

kamailio -c -f "${CFG_DIR}/kamailio.cfg"

echo "kamailio: starting (advertised address ${KAMAILIO_ADVERTISE_IP}, rtpengine ${RTPENGINE_SOCKET})"
exec kamailio -DD -E -f "${CFG_DIR}/kamailio.cfg" -P /var/run/kamailio/kamailio.pid -m 128 -M 16

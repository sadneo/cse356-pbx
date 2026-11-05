#!/bin/sh
# FreeSWITCH entrypoint: render the config templates with environment values, then start.
set -eu

CONF_DIR=/etc/freeswitch
TEMPLATE_DIR=/etc/freeswitch.tmpl

# Fill defaults so the container also starts outside docker compose.
: "${WEB_BASE_URL:=http://host.docker.internal:3000}"
: "${FREESWITCH_XML_CURL_USER:=freeswitch}"
: "${FREESWITCH_XML_CURL_SECRET:?FREESWITCH_XML_CURL_SECRET must be set}"
: "${KAMAILIO_CIDR:=172.28.0.20/32}"
: "${FS_LOG_LEVEL:=info}"
export WEB_BASE_URL FREESWITCH_XML_CURL_USER FREESWITCH_XML_CURL_SECRET KAMAILIO_CIDR FS_LOG_LEVEL

# Only these variables are substituted; FreeSWITCH's own $${...} and ${...} syntax stays intact.
SUBST_VARS='${WEB_BASE_URL} ${FREESWITCH_XML_CURL_USER} ${FREESWITCH_XML_CURL_SECRET} ${KAMAILIO_CIDR} ${FS_LOG_LEVEL}'

rm -rf "${CONF_DIR:?}"/*
cp -a "${TEMPLATE_DIR}/." "${CONF_DIR}/"
find "${CONF_DIR}" -type f -name '*.xml' | while read -r file; do
  envsubst "${SUBST_VARS}" < "${file}" > "${file}.rendered"
  mv "${file}.rendered" "${file}"
done

mkdir -p /var/lib/freeswitch/json_cdr/errors /var/lib/freeswitch/recordings

echo "freeswitch: starting (log level ${FS_LOG_LEVEL}, config service ${WEB_BASE_URL})"

# -nf: stay in the foreground, -nc: no interactive console (logs go to stdout via mod_console).
exec freeswitch -nf -nc -nonat -nonatmap \
  -base /usr/local/freeswitch \
  -conf "${CONF_DIR}" \
  -log /var/log/freeswitch \
  -db /var/lib/freeswitch/db \
  -recordings /var/lib/freeswitch/recordings \
  -storage /var/lib/freeswitch/storage \
  -run /var/run/freeswitch \
  -mod /usr/local/freeswitch/lib/freeswitch/mod \
  -temp /tmp

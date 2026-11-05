#!/bin/sh
# RTPEngine entrypoint.
#
# Three logical interfaces share one local address:
#   internal - used for the leg towards FreeSWITCH (private network, no NAT).
#   external - used for browsers and SIP phones; it advertises RTPENGINE_ADVERTISED_IP
#              in SDP/ICE so clients behind NAT or Docker port publishing can reach us.
#   lan      - for SIP phones that talk to Kamailio's private "LAN" listener (for example the
#              SIPp test clients): they get the real address instead of the advertised one.
# Kamailio selects them per leg with the `direction=` flag of the ng protocol.
set -eu

LOCAL_IP="${RTPENGINE_LOCAL_IP:-$(hostname -i | awk '{print $1}')}"
ADVERTISED_IP="${RTPENGINE_ADVERTISED_IP:-$LOCAL_IP}"
PORT_MIN="${RTP_PORT_MIN:-30000}"
PORT_MAX="${RTP_PORT_MAX:-30100}"
NG_LISTEN="${RTPENGINE_NG_LISTEN:-0.0.0.0:2223}"
LOG_LEVEL="${RTPENGINE_LOG_LEVEL:-6}"

echo "rtpengine: local=${LOCAL_IP} advertised=${ADVERTISED_IP} ports=${PORT_MIN}-${PORT_MAX} ng=${NG_LISTEN}"

# --table=-1 disables the kernel module and keeps everything in userspace.
# --delete-delay=0 frees ports immediately when a call ends.
exec rtpengine \
  --foreground \
  --log-stderr \
  --log-level="${LOG_LEVEL}" \
  --table=-1 \
  --interface="internal/${LOCAL_IP}" \
  --interface="external/${LOCAL_IP}!${ADVERTISED_IP}" \
  --interface="lan/${LOCAL_IP}" \
  --listen-ng="${NG_LISTEN}" \
  --port-min="${PORT_MIN}" \
  --port-max="${PORT_MAX}" \
  --delete-delay=0 \
  --pidfile=/tmp/rtpengine.pid

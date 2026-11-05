#!/bin/sh
# Start RTPEngine in userspace with the codecs shipped by the Debian package
# (G.711, Opus, G.729 via bcg729, G.723.1 via libavcodec).
#
# Named interfaces (internal / external / lan) and the advertised address for
# NAT and Docker port publishing land in the next commit.
set -eu

LOCAL_IP="${RTPENGINE_LOCAL_IP:-$(hostname -i | awk '{print $1}')}"
PORT_MIN="${RTP_PORT_MIN:-30000}"
PORT_MAX="${RTP_PORT_MAX:-30100}"
NG_LISTEN="${RTPENGINE_NG_LISTEN:-0.0.0.0:2223}"
LOG_LEVEL="${RTPENGINE_LOG_LEVEL:-6}"

echo "rtpengine: local=${LOCAL_IP} ports=${PORT_MIN}-${PORT_MAX} ng=${NG_LISTEN}"

# --table=-1 disables the kernel module and keeps everything in userspace.
# --delete-delay=0 frees ports immediately when a call ends.
exec rtpengine \
  --foreground \
  --log-stderr \
  --log-level="${LOG_LEVEL}" \
  --table=-1 \
  --interface="${LOCAL_IP}" \
  --listen-ng="${NG_LISTEN}" \
  --port-min="${PORT_MIN}" \
  --port-max="${PORT_MAX}" \
  --delete-delay=0 \
  --pidfile=/tmp/rtpengine.pid

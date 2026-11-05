# RTPEngine media relay and transcoder.
#
# The Debian package is built with libavcodec (G.723.1, Opus), bcg729 (G.729) and
# the userspace forwarder, which is all we need. The in-kernel forwarding module is
# intentionally not used so the container runs without extra privileges.
FROM debian:bookworm-slim

ARG DEBIAN_FRONTEND=noninteractive

RUN apt-get update && apt-get install -y --no-install-recommends \
      rtpengine-daemon \
      ca-certificates tini iproute2 \
    && rm -rf /var/lib/apt/lists/*

COPY entrypoint.sh /usr/local/bin/entrypoint.sh
RUN chmod +x /usr/local/bin/entrypoint.sh

# ng control protocol (used by Kamailio) and the default media port range.
EXPOSE 2223/udp

ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/entrypoint.sh"]

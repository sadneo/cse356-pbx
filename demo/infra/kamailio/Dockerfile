# Kamailio SIP edge: registrar, WebSocket/TLS terminator, load balancer for FreeSWITCH.
# Uses the Debian-packaged Kamailio (5.6.x) to keep the image small and reproducible.
FROM debian:bookworm-slim

ARG DEBIAN_FRONTEND=noninteractive

RUN apt-get update && apt-get install -y --no-install-recommends \
      kamailio \
      kamailio-postgres-modules \
      kamailio-tls-modules \
      kamailio-websocket-modules \
      kamailio-utils-modules \
      kamailio-extra-modules \
      ca-certificates gettext-base openssl postgresql-client tini \
    && rm -rf /var/lib/apt/lists/*

# The config is rendered from templates at start-up (see entrypoint.sh).
COPY kamailio.cfg.tmpl /etc/kamailio/kamailio.cfg.tmpl
COPY tls.cfg /etc/kamailio/tls.cfg
COPY entrypoint.sh /usr/local/bin/entrypoint.sh
RUN chmod +x /usr/local/bin/entrypoint.sh \
    && mkdir -p /etc/kamailio/certs /var/run/kamailio \
    && chown -R kamailio:kamailio /etc/kamailio /var/run/kamailio

# All ports are above 1024, so Kamailio does not need root.
USER kamailio

# SIP (UDP/TCP), SIPS (TLS 5061), WebSocket, secure WebSocket, internal FreeSWITCH-facing port.
EXPOSE 5060/udp 5060/tcp 5061/tcp 8080/tcp 8443/tcp 5070/udp 5070/tcp

HEALTHCHECK --interval=10s --timeout=5s --start-period=60s --retries=6 \
  CMD kamcmd core.uptime >/dev/null 2>&1 || exit 1

ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/entrypoint.sh"]

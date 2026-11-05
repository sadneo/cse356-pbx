# SIPp test client used by `pnpm e2e:sip`.
#
# It runs inside the docker network of the dev stack (see infra/docker-compose.yml) so it can
# talk to Kamailio on its private address, exactly like a SIP phone on the same LAN would.
FROM debian:bookworm-slim

RUN apt-get update \
    && apt-get install -y --no-install-recommends sip-tester ca-certificates \
    && rm -rf /var/lib/apt/lists/*

# Scenarios are mounted at run time (see infra/scripts/e2e/run.mjs).
WORKDIR /scenarios
ENTRYPOINT ["sipp"]

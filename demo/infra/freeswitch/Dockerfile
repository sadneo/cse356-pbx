# syntax=docker/dockerfile:1
#
# FreeSWITCH built from source with a deliberately small module set.
#
# Why from source: the official SignalWire apt repository requires an access
# token, so a reproducible open build is easier to keep in a public repo.
#
# Codec policy: FreeSWITCH only handles G.711 (PCMU/PCMA) and Opus. G.729 and
# G.723.1 are transcoded at the edge by RTPEngine, which keeps FreeSWITCH CPU
# usage low and avoids licensing/packaging work for those codecs here.

ARG DEBIAN_RELEASE=bookworm

# ---------------------------------------------------------------------------
# Build stage
# ---------------------------------------------------------------------------
FROM debian:${DEBIAN_RELEASE}-slim AS build

ARG FS_VERSION=v1.10.12
ARG DEBIAN_FRONTEND=noninteractive

RUN apt-get update && apt-get install -y --no-install-recommends \
      build-essential ca-certificates git cmake pkg-config autoconf automake \
      libtool libtool-bin yasm nasm wget unzip \
      libssl-dev libcurl4-openssl-dev libpcre3-dev libspeex-dev libspeexdsp-dev \
      libedit-dev libldns-dev libsqlite3-dev zlib1g-dev libjpeg-dev libtiff-dev \
      libopus-dev libsndfile1-dev uuid-dev \
    && rm -rf /var/lib/apt/lists/*

ENV PKG_CONFIG_PATH=/usr/local/lib/pkgconfig \
    LD_LIBRARY_PATH=/usr/local/lib

# libks (required by recent FreeSWITCH releases). A full clone is needed because the
# CMake build derives its version from git history (`git describe`).
RUN git clone https://github.com/signalwire/libks.git /usr/src/libks \
    && cd /usr/src/libks \
    && cmake . -DCMAKE_BUILD_TYPE=Release \
    && make -j"$(nproc)" && make install

# sofia-sip (SIP stack used by mod_sofia)
RUN git clone --depth 1 https://github.com/freeswitch/sofia-sip.git /usr/src/sofia-sip \
    && cd /usr/src/sofia-sip \
    && ./bootstrap.sh \
    && ./configure --prefix=/usr/local --with-glib=no --without-doxygen \
    && make -j"$(nproc)" && make install

# spandsp (DSP helpers required by the FreeSWITCH core)
RUN git clone --depth 1 https://github.com/freeswitch/spandsp.git /usr/src/spandsp \
    && cd /usr/src/spandsp \
    && ./bootstrap.sh \
    && ./configure --prefix=/usr/local \
    && make -j"$(nproc)" && make install

RUN ldconfig

# FreeSWITCH itself
RUN git clone --depth 1 --branch "${FS_VERSION}" https://github.com/signalwire/freeswitch.git /usr/src/freeswitch

WORKDIR /usr/src/freeswitch
RUN ./bootstrap.sh -j

# Replace the default module list with the minimal set this platform needs. The file is kept
# free of comments on purpose: the FreeSWITCH build treats every `#` word as a disabled module.
#   - G.711 (PCMU/PCMA) is built into the core.
#   - G.729 / G.723.1 are transcoded by RTPEngine, so no extra codec modules are built here.
COPY modules.conf /usr/src/freeswitch/modules.conf

RUN ./configure --prefix=/usr/local/freeswitch --disable-debug \
      --enable-portable-binary \
    && make -j"$(nproc)" \
    && make install

# ---------------------------------------------------------------------------
# Runtime stage
# ---------------------------------------------------------------------------
FROM debian:${DEBIAN_RELEASE}-slim AS runtime

ARG DEBIAN_FRONTEND=noninteractive

RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates curl gettext-base tini \
      libssl3 libcurl4 libpcre3 libspeex1 libspeexdsp1 libedit2 libldns3 \
      libsqlite3-0 zlib1g libjpeg62-turbo libtiff6 libopus0 libsndfile1 \
      libuuid1 \
    && rm -rf /var/lib/apt/lists/*

COPY --from=build /usr/local /usr/local
RUN ldconfig

# Config is rendered from templates at container start (see entrypoint.sh).
COPY conf /etc/freeswitch.tmpl
COPY scripts/ /usr/local/bin/
COPY entrypoint.sh /usr/local/bin/entrypoint.sh
RUN chmod +x /usr/local/bin/entrypoint.sh /usr/local/bin/upload-voicemail.sh \
      /usr/local/bin/upload-recording.sh

RUN mkdir -p /etc/freeswitch /var/log/freeswitch /var/run/freeswitch /var/lib/freeswitch/db \
      /var/lib/freeswitch/recordings /var/lib/freeswitch/storage \
      /var/lib/freeswitch/http_cache \
      /usr/local/freeswitch/sounds/moh

# Default hold music (generated chimes). Mount or replace with licensed music in production.
# The path must match $${sounds_dir}/moh in conf/autoload_configs/local_stream.conf.xml; this
# build keeps its sounds in /usr/local/freeswitch/sounds.
COPY moh/ /usr/local/freeswitch/sounds/moh/

ENV PATH="/usr/local/freeswitch/bin:${PATH}"

# SIP from Kamailio only (the ACL lands with the Sofia profile).
EXPOSE 5080/udp 5080/tcp

HEALTHCHECK --interval=15s --timeout=5s --start-period=30s --retries=5 \
  CMD fs_cli -x status | grep -q "UP" || exit 1

ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/entrypoint.sh"]

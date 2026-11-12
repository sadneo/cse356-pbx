FROM docker.io/library/node:24.22.2-bookworm-slim

# tsdown's process-tree cleanup needs ps when restarting a server.
RUN apt-get update \
    && apt-get install --yes --no-install-recommends procps \
    && rm -rf /var/lib/apt/lists/*
RUN npm install --global pnpm@12.9.0
WORKDIR /workspace
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/web/package.json apps/web/package.json
COPY services/identity/package.json services/identity/package.json
COPY services/pbx/package.json services/pbx/package.json
COPY services/telephony/package.json services/telephony/package.json
COPY services/calls-media/package.json services/calls-media/package.json
COPY services/billing/package.json services/billing/package.json
COPY services/provisioning/package.json services/provisioning/package.json
COPY packages/build/package.json packages/build/package.json
COPY packages/contracts/package.json packages/contracts/package.json
COPY packages/runtime/package.json packages/runtime/package.json
COPY patches/ patches/
RUN pnpm install --frozen-lockfile
COPY . .

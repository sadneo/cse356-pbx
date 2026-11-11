#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."

pnpm install --frozen-lockfile
pnpm exec playwright install --with-deps chromium
pnpm test:integration

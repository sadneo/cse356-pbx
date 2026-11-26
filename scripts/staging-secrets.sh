#!/usr/bin/env bash
# Dummy staging secrets on staging-build, read by the staging hive's deployment.keys.
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."

if [[ ! -e /etc/pbx-staging-slot-host ]]; then
  echo "Run this on staging-build (just staging-secrets)." >&2
  exit 2
fi
dir=/root/.local/state/pbx-staging
files=(secrets.yaml kamailio-secret.yaml pstn-secret.yaml)
for file in "${files[@]}"; do
  if [[ -e $dir/$file ]]; then
    echo "Refusing to overwrite $dir/$file." >&2
    exit 2
  fi
done

umask 077
install -d -m 0700 "$dir"
new=$(mktemp -d "$dir/.new.XXXXXX")
trap 'rm -rf -- "$new"' EXIT
# The fake vendor on staging-load accepts only vendor-user / vendor-pass.
export STRIPE_SECRET_KEY=sk_test_staging_dummy DIDWW_API_KEY=staging-dummy \
  PSTN_US_USERNAME=vendor-user PSTN_US_PASSWORD=vendor-pass \
  PSTN_INTL_USERNAME=vendor-user PSTN_INTL_PASSWORD=vendor-pass
pnpm --silent secrets:generate >"$new/secrets.yaml"
pnpm --silent secrets:generate --kamailio >"$new/kamailio-secret.yaml"
pnpm --silent secrets:generate --pstn >"$new/pstn-secret.yaml"
for file in "${files[@]}"; do
  # ln refuses an existing target.
  ln -- "$new/$file" "$dir/$file"
done
echo "Wrote ${files[*]} to $dir."

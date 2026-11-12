#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."

output=${1:?Usage: publish.sh <release-file>}
repository=${GITHUB_REPOSITORY,,}
images=$(nix build .#packages.x86_64-linux.release-images --no-link --print-out-paths --accept-flake-config)
temporary=$(mktemp -d)
trap 'rm -rf "$temporary"' EXIT

jq -n --arg repository "$repository" --arg revision "$GITHUB_SHA" \
  '{repository: $repository, revision: $revision, system: "x86_64-linux", images: {}}' >"$temporary/release.json"

while IFS= read -r service; do
  name="ghcr.io/$repository-$service"
  echo "Publishing $name:sha-$GITHUB_SHA"
  # Nix-built archives are unsigned; registry connections still use TLS.
  "$images/$service" | skopeo --insecure-policy copy --digestfile "$temporary/digest" \
    docker-archive:/dev/stdin "docker://$name:sha-$GITHUB_SHA"
  jq --arg service "$service" --arg image "$name@$(cat "$temporary/digest")" \
    '.images[$service] = $image' "$temporary/release.json" >"$temporary/next.json"
  mv "$temporary/next.json" "$temporary/release.json"
done < <(jq -r 'keys[]' services/catalog.json)

while IFS= read -r image; do
  if ! skopeo inspect --no-creds --raw "docker://$image" >/dev/null; then
    echo "Set the GHCR packages to public and rerun CI: $image" >&2
    exit 1
  fi
done < <(jq -r '.images[]' "$temporary/release.json")

mkdir -p -- "$(dirname -- "$output")"
mv "$temporary/release.json" "$output"

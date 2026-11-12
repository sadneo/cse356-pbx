#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."

candidate=${1:?Usage: validate-release.sh <release-file>}
jq -e --slurpfile catalog services/catalog.json '
  (.repository | type == "string" and test("^[a-z0-9._-]+/[a-z0-9._-]+$"))
  and (.revision | type == "string" and test("^[0-9a-f]{40}$"))
  and .system == "x86_64-linux"
  and (.images | keys) == ($catalog[0] | keys)
  and all(.images[]; type == "string" and test("^ghcr[.]io/[a-z0-9._/-]+@sha256:[0-9a-f]{64}$"))
' "$candidate" >/dev/null

temporary=$(mktemp -d)
cp flake/release.json "$temporary/original.json"
trap 'cp "$temporary/original.json" flake/release.json; rm -rf "$temporary"' EXIT
cp "$candidate" "$temporary/candidate.json"
cp "$temporary/candidate.json" flake/release.json
nix eval --accept-flake-config --no-write-lock-file --json .#colmenaHive.nodes \
  --apply 'nodes: builtins.mapAttrs (_: node: node.config.system.build.toplevel.drvPath) nodes' >/dev/null

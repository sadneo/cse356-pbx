#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."

if [[ $# -ne 1 || ! ${1:-} =~ ^[0-9a-fA-F]{7,40}$ ]]; then
  echo "Usage: promote.sh <commit-sha>" >&2
  exit 1
fi
if ! git diff --quiet HEAD -- flake/release.json; then
  echo "Commit or stash changes to flake/release.json before promoting." >&2
  exit 1
fi

repository=$(jq -r '.repository' flake/release.json)
commit=$(gh api "repos/$repository/commits/$1" --jq '.sha')
run=$(gh run list --repo "$repository" --workflow ci.yaml --branch main \
  --commit "$commit" --status success --json databaseId,event \
  --jq '[.[] | select(.event == "push" or .event == "workflow_dispatch")][0].databaseId // empty')
if [[ -z $run ]]; then
  echo "No successful main-branch release exists for $commit." >&2
  exit 1
fi

temporary=$(mktemp -d)
trap 'rm -rf "$temporary"' EXIT
gh run download "$run" --repo "$repository" --name pbx-release --dir "$temporary"
if ! jq -e --arg repository "$repository" --arg revision "$commit" \
  '.repository == $repository and .revision == $revision' "$temporary/release.json" >/dev/null; then
  echo "Release artifact does not match $repository at $commit." >&2
  exit 1
fi
bash scripts/validate-release.sh "$temporary/release.json"
cp "$temporary/release.json" flake/release.json
echo "Selected $commit. Review and commit flake/release.json, then deploy separately."

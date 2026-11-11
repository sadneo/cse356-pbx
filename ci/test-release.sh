#!/usr/bin/env bash
set -euo pipefail
root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
temporary=$(mktemp -d)
trap 'rm -rf "$temporary"' EXIT

mkdir -p "$temporary"/{bin,ci,scripts,services,flake,images}
cp "$root/ci/publish.sh" "$temporary/ci/"
cp "$root/scripts/promote.sh" "$temporary/scripts/"
cp "$root/services/catalog.json" "$temporary/services/"
export FIXTURE_ROOT=$temporary
export GITHUB_REPOSITORY=example/pbx
export GITHUB_SHA=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
export FIXTURE_DIGEST=sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb

for command in nix skopeo gh; do
  printf '#!%s\n' "$(command -v bash)" >"$temporary/bin/$command"
done
cat >>"$temporary/bin/nix" <<'SH'
echo "$FIXTURE_ROOT/images"
SH
cat >>"$temporary/bin/skopeo" <<'SH'
set -euo pipefail
if [[ $1 == --insecure-policy ]]; then
  printf '%s\n' "$FIXTURE_DIGEST" > "$4"
else
  [[ ${FAIL_PULL:-0} != 1 ]]
fi
SH
cat >>"$temporary/bin/gh" <<'SH'
set -euo pipefail
case "$1 $2" in
  "api "*) echo "$GITHUB_SHA" ;;
  "run list") echo 42 ;;
  "run download")
    while [[ $1 != --dir ]]; do shift; done
    cp "$FIXTURE_ROOT/published.json" "$2/release.json"
    ;;
esac
SH
chmod +x "$temporary/bin/"*
export PATH="$temporary/bin:$PATH"

bash "$temporary/ci/publish.sh" "$temporary/published.json"
jq -e --slurpfile catalog "$temporary/services/catalog.json" '
  .repository == env.GITHUB_REPOSITORY and .revision == env.GITHUB_SHA
  and (.images | keys) == ($catalog[0] | keys)
  and all(.images[]; endswith("@" + env.FIXTURE_DIGEST))
' "$temporary/published.json" >/dev/null

if FAIL_PULL=1 bash "$temporary/ci/publish.sh" "$temporary/private.json"; then
  echo "Private images unexpectedly produced a release." >&2
  exit 1
fi
test ! -e "$temporary/private.json"

jq -n --arg repository "$GITHUB_REPOSITORY" \
  '{repository: $repository, revision: null, system: "x86_64-linux", images: null}' >"$temporary/flake/release.json"
git -C "$temporary" init --quiet
git -C "$temporary" config user.name "Release test"
git -C "$temporary" config user.email "release@example.test"
git -C "$temporary" add flake/release.json
git -C "$temporary" commit --quiet -m "Initial release"
bash "$temporary/scripts/promote.sh" "${GITHUB_SHA:0:7}"
cmp "$temporary/flake/release.json" "$temporary/published.json"

git -C "$temporary" add flake/release.json
git -C "$temporary" commit --quiet -m "Promoted release"
cp "$temporary/flake/release.json" "$temporary/previous.json"
jq '.revision = "0000000000000000000000000000000000000000"' "$temporary/published.json" >"$temporary/wrong.json"
mv "$temporary/wrong.json" "$temporary/published.json"
if bash "$temporary/scripts/promote.sh" "${GITHUB_SHA:0:7}"; then
  echo "A mismatched commit unexpectedly promoted." >&2
  exit 1
fi
cmp "$temporary/flake/release.json" "$temporary/previous.json"
echo "Release script checks passed."

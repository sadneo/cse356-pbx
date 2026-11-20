#!/usr/bin/env bash
# Bash/yq alternative; the pnpm command uses operator-password.ts.

die() {
  printf '%s\n' "$*" >&2
  exit 1
}

hash_password() {
  local password confirmation
  IFS= read -r -s -p 'Operator password: ' password
  printf '\n' >&2
  IFS= read -r -s -p 'Confirm password: ' confirmation
  printf '\n' >&2
  [[ $password == "$confirmation" ]] || die 'Passwords do not match'
  ((${#password} >= 1 && ${#password} <= 256)) || die 'Password must contain 1 to 256 characters'

  printf '%s' "$password" | pnpm --silent exec tsx -e '
    import { readFileSync } from "node:fs";
    import { hashPassword } from "./packages/runtime/src/auth.ts";
    hashPassword(readFileSync(0, "utf8")).then(hash => process.stdout.write(hash));
  '
}

build_manifest() {
  local workspace=$1

  # Resolve each document's anchors before removing or rearranging resources.
  # shellcheck disable=SC2016
  if ! yq ea 'explode(.) as $doc ireduce ([]; . + [$doc])' \
    "$workspace/original" >"$workspace/documents" 2>/dev/null; then
    die 'Invalid secrets manifest; refusing to change credentials'
  fi
  yq -e '
    length > 0 and
    (map(select(.apiVersion != "v1" or
      (.kind != "Secret" and .kind != "List") or
      (.kind == "List" and (.items | tag) != "!!seq"))) | length) == 0
  ' "$workspace/documents" >/dev/null || die 'Expected Kubernetes Secrets or Lists of Secrets'

  yq '
    {"apiVersion": "v1", "kind": "List", "items":
      ([.[] | select(.kind == "List") | .items[]] + [.[] | select(.kind == "Secret")])}
  ' "$workspace/documents" >"$workspace/manifest"
  yq -e '
    (.items | map(select(.apiVersion != "v1" or .kind != "Secret" or
      (.metadata.name | tag) != "!!str" or .metadata.name == "")) | length) == 0 and
    (.items | length) == (.items | unique_by([.metadata.namespace // "default", .metadata.name]) | length)
  ' "$workspace/manifest" >/dev/null || die 'Invalid or duplicate Secret definitions'

  HASH_FILE="$workspace/hash" yq -n '
    {"apiVersion": "v1", "kind": "Secret",
     "metadata": {"name": "pbx-operator", "namespace": "pbx"},
     "stringData": {"passwordHash": load_str(strenv(HASH_FILE))}}
  ' >"$workspace/operator"
  OPERATOR_FILE="$workspace/operator" yq -i '
    .items = ((.items | map(select(.metadata.name != "pbx-operator" or .metadata.namespace != "pbx")))
      + [load(strenv(OPERATOR_FILE))]) |
    (.. | select(tag == "!!str")) style="double"
  ' "$workspace/manifest"
}

# Runs on cluster-1. The archive on stdin contains only manifest and operator.
apply_remote() (
  set -euo pipefail
  umask 077
  file=$1
  expected=$2
  exec 9>"$file.operator.lock"
  flock -x 9
  [[ -f $file && ! -L $file ]] || die 'Expected a regular secrets file'
  [[ $(sha256sum "$file" | cut -d ' ' -f 1) == "$expected" ]] ||
    die 'Secrets file changed; rerun the command'

  staging=$(mktemp -d "$file.XXXXXX")
  trap 'rm -rf -- "$staging"' EXIT
  tar -xf - -C "$staging" -- manifest operator
  chmod 600 "$staging/manifest" "$staging/operator"
  if ! k3s kubectl -n pbx apply --dry-run=server -f "$staging/operator" >/dev/null 2>&1; then
    die 'Secret validation failed; persistent credentials unchanged'
  fi
  mv -f -- "$staging/manifest" "$file"
  if ! k3s kubectl -n pbx apply -f "$staging/operator" >/dev/null 2>&1; then
    die 'Secret saved to disk but apply failed; rerun the command to finish'
  fi
  k3s kubectl -n pbx rollout restart deployment/identity
  k3s kubectl -n pbx rollout status deployment/identity --timeout=5m
)

deploy() {
  local destination=$1 workspace=$2
  local expected remote_command
  expected=$(sha256sum "$workspace/original" | cut -d ' ' -f 1)

  # Send executable code as the command, and credentials separately through stdin.
  printf -v remote_command '%q' "$(declare -f die apply_remote)
    apply_remote /var/lib/pbx-platform/secrets.yaml '$expected'"
  tar -C "$workspace" -cf - manifest operator |
    ssh -T "$destination" "bash -c $remote_command"
}

main() (
  set -euo pipefail
  set +x
  umask 077
  cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."

  [[ $# == 1 && $1 =~ ^root@[a-zA-Z0-9][a-zA-Z0-9.:-]*$ ]] ||
    die 'Usage: bash scripts/operator-password.sh root@<cluster1-ip>'
  local destination=$1 command workspace origin
  [[ -t 0 ]] || die 'Run this command in an interactive terminal'
  for command in ssh pnpm yq sha256sum tar; do
    command -v "$command" >/dev/null || die "Missing command: $command"
  done
  [[ $(yq --version) == *github.com/mikefarah/yq*'version v4.'* ]] ||
    die "Requires Mike Farah's yq v4"

  workspace=$(mktemp -d)
  trap 'rm -rf -- "$workspace"' EXIT
  hash_password >"$workspace/hash"
  ssh -T "$destination" 'cat /var/lib/pbx-platform/secrets.yaml' >"$workspace/original"
  build_manifest "$workspace"
  deploy "$destination" "$workspace"

  origin=$(ssh -T "$destination" 'k3s kubectl -n pbx exec deploy/identity -- printenv PUBLIC_ORIGIN')
  [[ $origin == https://* ]] || die 'Password configured, but PUBLIC_ORIGIN must use HTTPS for secure login'
  printf 'Operator password configured. Log in as operator at %s/login\n' "${origin%/}"
)

if [[ ${BASH_SOURCE[0]} == "$0" ]]; then
  main "$@"
fi

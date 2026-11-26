# shellcheck shell=bash
# writeShellApplication adds the shebang and strict mode.
#
# Applies the shared dashboards and IP aliases in HOMER_PROVISIONING_DIR to Homer, then again
# whenever those files change. Dashboards this user owns that the files no longer list are deleted,
# and aliases tagged "provisioned" are replaced. Run with --apply to apply once.
#
# HOMER_URL: Homer's base URL. HOMER_USER and HOMER_PASSWORD_FILE: an admin account.
# HOMER_PROVISIONING_DIR: dashboards.json (a list of v4 dashboard objects) and aliases.json (a list
# of v4 alias objects).

api="${HOMER_URL}/api/v4"
dir="${HOMER_PROVISIONING_DIR}"
tag=provisioned

# request METHOD PATH [BODY]: prints the response body and fails on an HTTP error.
request() {
  curl -fsS -X "$1" "$api$2" -H "Authorization: Bearer $token" -H 'Content-Type: application/json' \
    ${3:+--data-binary "$3"}
}

apply() {
  token=$(jq -n --arg username "$HOMER_USER" --rawfile password "$HOMER_PASSWORD_FILE" \
    '{username: $username, password: ($password | rtrimstr("\n"))}' |
    curl -fsS -X POST "$api/auth/sessions" -H 'Content-Type: application/json' --data-binary @- |
    jq -r .data.token)

  # Listing an account with no dashboards creates Homer's defaults; the loop below deletes them.
  local owned dashboard id
  owned=$(request GET /dashboards | jq -c --arg owner "$HOMER_USER" '[.data.items[] | select(.owner == $owner) | .id]')
  while IFS= read -r dashboard; do
    id=$(jq -r .id <<<"$dashboard")
    if jq -e --arg id "$id" 'any(.[]; . == $id)' <<<"$owned" >/dev/null; then
      request PUT "/dashboards/$id" "$dashboard" >/dev/null
    else
      request POST /dashboards "$dashboard" >/dev/null
    fi
    echo "Applied dashboard $id"
  done < <(jq -c '.[]' "$dir/dashboards.json")
  jq -r --slurpfile keep "$dir/dashboards.json" '.[] | select(IN($keep[0][].id) | not)' <<<"$owned" |
    while IFS= read -r id; do
      request DELETE "/dashboards/$id" >/dev/null
      echo "Deleted dashboard $id"
    done

  request GET '/aliases?limit=10000' |
    jq -r --arg tag "$tag" '.data.items[] | select(.tag1 == $tag) | .guid' |
    while IFS= read -r id; do
      request DELETE "/aliases/$id" >/dev/null
    done
  jq -c --arg tag "$tag" '.[] | . + {tag1: $tag, status: true}' "$dir/aliases.json" |
    while IFS= read -r alias; do
      request POST /aliases "$alias" >/dev/null
    done
  echo "Applied $(jq length "$dir/aliases.json") aliases"
}

if [[ ${1:-} == --apply ]]; then
  apply
  exit
fi

applied=
while true; do
  current=$(cat "$dir"/*.json | sha256sum)
  if [[ $current != "$applied" ]]; then
    if curl -fsS -o /dev/null "$HOMER_URL/health" && "$0" --apply; then
      applied=$current
    else
      echo "Provisioning failed; retrying in 30 seconds" >&2
    fi
  fi
  sleep 30
done

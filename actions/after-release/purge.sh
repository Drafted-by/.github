#!/usr/bin/env bash
# purge.sh        purges the whole Cloudflare zone, then proves that PAGE_URL is not the old copy
# purge.sh check  proves the token, the zone, the health endpoint and the page; the cache is untouched
set -euo pipefail

if [ -z "${CF_TOKEN:-}" ] || [ -z "${CF_ZONE:-}" ]; then
  echo "::error::The Cloudflare token or zone is missing: the cache was NOT purged"
  exit 1
fi
[[ "$PAGE_URL" =~ ^https://[^/]+ ]] || { echo "::error::page_url must be an HTTPS URL"; exit 1; }
origin="${BASH_REMATCH[0]}"
agent='Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

purge() {
  local answer attempt
  for attempt in 1 2 3; do
    # The token reaches curl on stdin, never on the command line.
    answer="$(printf 'header = "Authorization: Bearer %s"\n' "$CF_TOKEN" | curl -sS --max-time 30 -K - -X POST \
      -H 'Content-Type: application/json' --data "$1" \
      "https://api.cloudflare.com/client/v4/zones/$CF_ZONE/purge_cache")" || answer=""
    if jq -e '.success == true' >/dev/null 2>&1 <<<"$answer"; then return 0; fi
    echo "Attempt $attempt refused: $(jq -c .errors 2>/dev/null <<<"$answer" || echo 'no JSON answer')"
    sleep 5
  done
  return 1
}

# Sets code, status (cf-cache-status) and age from a fresh request of the page.
read_page() {
  local headers
  headers="$(curl -sS -o /dev/null -D - --max-time 15 -A "$agent" "$PAGE_URL" | tr -d '\r')" || headers=""
  code="$(awk 'toupper($1) ~ /^HTTP/ {print $2}' <<<"$headers" | tail -1)"
  status="$(awk -F': ' 'tolower($1) == "cf-cache-status" {print $2}' <<<"$headers" | tail -1)"
  age="$(awk -F': ' 'tolower($1) == "age" {print $2}' <<<"$headers" | tail -1)"
}

if [ "${1:-}" = check ]; then
  purge "{\"files\":[\"$origin/.well-known/ci-configuration-check\"]}" || {
    echo "::error::Cloudflare refuses this token or zone"
    exit 1
  }
  release="$(curl -fsS --max-time 10 "$origin/api/health" | jq -r '.release // empty')" || release=""
  [[ "$release" =~ ^[0-9a-f]{40}$ ]] || { echo "::error::$origin/api/health does not report a release SHA"; exit 1; }
  read_page
  if [ "$code" != 200 ] || [ -z "$status" ]; then
    echo "::error::$PAGE_URL cannot prove a purge (HTTP ${code:-none}, cf-cache-status ${status:-none})"
    exit 1
  fi
  echo "Cloudflare accepts the token; $origin serves $release; $PAGE_URL answers $status"
  exit 0
fi

purge '{"purge_everything":true}' || {
  echo "::error::Cloudflare refused the purge 3 times: old pages may still be served"
  exit 1
}
since=$SECONDS
echo "Cloudflare accepted the purge of $origin" | tee -a "$GITHUB_STEP_SUMMARY"
# Cloudflare also answers success when it removed nothing: a HIT older than the purge is the old copy.
for attempt in 1 2 3 4; do
  sleep 5
  read_page
  fresh=true
  [ "$code" = 200 ] || fresh=false
  case "$status" in
    "" | STALE | UPDATING) fresh=false ;;
    HIT) { [ -n "$age" ] && [ "$age" -le $((SECONDS - since + 2)) ]; } || fresh=false ;;
  esac
  if [ "$fresh" = true ]; then
    echo "$PAGE_URL after the purge: $status${age:+ (age $age)}" | tee -a "$GITHUB_STEP_SUMMARY"
    exit 0
  fi
  echo "$PAGE_URL not confirmed: HTTP ${code:-none}, ${status:-no cf-cache-status}, age ${age:-none} (attempt $attempt)"
done
echo "::error::$PAGE_URL could not be confirmed fresh after the purge (HTTP ${code:-none}, ${status:-none}, age ${age:-none})"
exit 1

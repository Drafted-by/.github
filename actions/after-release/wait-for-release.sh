#!/usr/bin/env bash
# Waits until the site serves RELEASE_SHA three times in a row, for WAIT_SECONDS at most.
# Stops waiting, successfully, when a newer release of main went live instead: the caller then purges at
# once, and the newer release purges again in its own run.
set -euo pipefail

[[ "$RELEASE_SHA" =~ ^[0-9a-f]{40}$ ]] || { echo "::error::release must be a full commit SHA"; exit 1; }
[[ "$PAGE_URL" =~ ^https://[^/]+ ]] || { echo "::error::page_url must be an HTTPS URL"; exit 1; }
health_url="${BASH_REMATCH[0]}/api/health"

deadline=$((SECONDS + WAIT_SECONDS))
streak=0
first=""
compared=""
live=""
while [ "$SECONDS" -lt "$deadline" ]; do
  live="$(curl -fsS --max-time 10 "$health_url?probe=$GITHUB_RUN_ID-$SECONDS" 2>/dev/null | jq -r '.release // empty' 2>/dev/null)" || live=""
  [[ "$live" =~ ^[0-9a-f]{40}$ ]] || live=""
  if [ "$live" = "$RELEASE_SHA" ]; then
    streak=$((streak + 1))
    if [ "$streak" -ge 3 ]; then
      echo "$health_url serves $RELEASE_SHA (3 times in a row)"
      sleep 20 # let the replaced container stop, so that it cannot refill the cache
      exit 0
    fi
    sleep 5
    continue
  fi
  streak=0
  first="${first:-$live}"
  # During a rollback the live release is newer from the start: only a change during the wait counts.
  if [ -n "$live" ] && [ "$live" != "$compared" ] && { [ "$ROLLBACK" != true ] || [ "$live" != "$first" ]; }; then
    status="$(gh api "repos/$GITHUB_REPOSITORY/compare/$RELEASE_SHA...$live" --jq .status 2>/dev/null)" || status=""
    if [ "$status" = ahead ]; then
      echo "::notice::$health_url already serves $live, newer than $RELEASE_SHA: no need to wait"
      exit 0
    fi
    [ -z "$status" ] || compared="$live"
  fi
  echo "live: ${live:-unreachable}; waiting for $RELEASE_SHA"
  sleep 15
done
echo "::error::$health_url does not serve $RELEASE_SHA after $WAIT_SECONDS s (last: ${live:-unreachable}): the cache was NOT purged. Once it is live, run this workflow by hand."
exit 1

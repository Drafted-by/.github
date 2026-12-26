#!/usr/bin/env bash
# Waits until the site serves RELEASE_SHA three times in a row, for WAIT_SECONDS at most.
# With ALREADY_SERVED=true, one reading is enough and no old container is left to wait for.
# With FIRST_PURGE=true, the cache is also purged as soon as the release answers: until then, cached pages ask
# for scripts that left with the replaced container. The purge that follows the wait is still the one that counts.
# One reading is enough for the early purge: a release that answers once, then falls, has already emptied the cache.
# Stops waiting, successfully, when a newer release of main went live instead: the caller then purges at
# once, and the newer release purges again in its own run.
set -euo pipefail

[[ "$RELEASE_SHA" =~ ^[0-9a-f]{40}$ ]] || { echo "::error::release must be a full commit SHA"; exit 1; }
[[ "$PAGE_URL" =~ ^https://[^/]+ ]] || { echo "::error::page_url must be an HTTPS URL"; exit 1; }
health_url="${BASH_REMATCH[0]}/api/health"

needed=3
settle=20 # let the replaced container stop, so that it cannot refill the cache
if [ "${ALREADY_SERVED:-false}" = true ]; then
  needed=1
  settle=0
fi
deadline=$((SECONDS + WAIT_SECONDS))
streak=0
first=""
compared=""
retry=0
live=""
seen=none
first_purge="${FIRST_PURGE:-false}"
FIRST_PURGE_DONE="$(mktemp)"
rm "$FIRST_PURGE_DONE"
export FIRST_PURGE_DONE
while [ "$SECONDS" -lt "$deadline" ]; do
  live="$(curl -fsS --max-time 10 "$health_url?probe=$GITHUB_RUN_ID-$SECONDS" 2>/dev/null | jq -r '.release // empty' 2>/dev/null)" || live=""
  [[ "$live" =~ ^[0-9a-f]{40}$ ]] || live=""
  if [ "$live" = "$RELEASE_SHA" ]; then
    streak=$((streak + 1))
    if [ "$streak" -ge "$needed" ]; then
      echo "$health_url serves $RELEASE_SHA ($needed in a row)"
      sleep "$settle"
      exit 0
    fi
    if [ "$first_purge" = true ] && [ ! -e "$FIRST_PURGE_DONE" ]; then
      # At most 60 s, given back to the wait: a slow or refused early purge must not cost the readings below.
      before=$SECONDS
      timeout 60 bash "$(dirname "$0")/purge.sh" first || echo "::warning::The early purge failed; the full purge follows"
      deadline=$((deadline + SECONDS - before))
    fi
    sleep 5
    continue
  fi
  streak=0
  first="${first:-$live}"
  # During a rollback the live release is newer from the start: only a change during the wait counts.
  if [ -n "$live" ] && [ "$live" != "$compared" ] && [ "$SECONDS" -ge "$retry" ] && { [ "$ROLLBACK" != true ] || [ "$live" != "$first" ]; }; then
    status="$(gh api "repos/$GITHUB_REPOSITORY/compare/$RELEASE_SHA...$live" --jq .status 2>/dev/null)" || status=""
    if [ "$status" = ahead ]; then
      echo "::notice::$health_url already serves $live, newer than $RELEASE_SHA: no need to wait"
      exit 0
    fi
    # no answer: GitHub is asked again in 15 s, not at every reading
    if [ -n "$status" ]; then compared="$live"; else retry=$((SECONDS + 15)); fi
  fi
  [ "$live" = "$seen" ] || echo "live: ${live:-unreachable}; waiting for $RELEASE_SHA"
  seen="$live"
  sleep 3
done
purged="the cache was NOT purged"
[ ! -e "$FIRST_PURGE_DONE" ] || purged="only the early purge was done, the final purge was NOT"
echo "::error::$health_url does not serve $RELEASE_SHA after $WAIT_SECONDS s (last: ${live:-unreachable}): $purged. Once it is live, run this workflow by hand."
exit 1

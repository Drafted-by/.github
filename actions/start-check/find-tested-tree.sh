#!/usr/bin/env bash
# Decides whether TARGET_SHA already passed Check, and writes skip and reason to GITHUB_OUTPUT:
# - rollback: production holds a qualified release record for this source and image;
# - otherwise: a successful same-repository pull request run of WORKFLOW_PATH recorded this exact tree.
# Any doubt or API failure answers skip=false, so the caller runs the full verification.
set -euo pipefail

decide() {
  printf 'skip=%s\nreason=%s\n' "$1" "$2" >>"$GITHUB_OUTPUT"
  echo "$3"
  exit 0
}
lookup_failed() {
  echo "::warning::$1"
  decide false lookup-error "Lookup failed; running the full verification"
}
api() { gh api "repos/$GITHUB_REPOSITORY/$1" 2>/dev/null; }

[[ "$TARGET_SHA" =~ ^[0-9a-f]{40}$ ]] || decide false no-match "The target is not a full commit SHA; running the full verification"

if [ "$GITHUB_EVENT_NAME" = workflow_dispatch ]; then
  status="$(api "compare/$TARGET_SHA...main" | jq -r .status)" || lookup_failed "Could not compare $TARGET_SHA with main"
  case "$status" in
    ahead | identical) ;;
    *) decide false not-on-main "$TARGET_SHA is not an ancestor of main (${status:-unknown}); running the full verification" ;;
  esac
fi

if [ "$ROLLBACK" = true ]; then
  record="$(api "contents/releases/$TARGET_SHA.json?ref=$PRODUCTION_REF" | jq -r .content | base64 -d)" || record=""
  if [ -n "$IMAGE_REPO" ] && jq -e --arg sha "$TARGET_SHA" --arg image "$IMAGE_REPO" \
    '.source == $sha and .image == $image and (.digest | type == "string" and test("^sha256:[a-f0-9]{64}$"))' \
    >/dev/null 2>&1 <<<"$record"; then
    decide true rollback-qualified "$TARGET_SHA is a qualified release on $PRODUCTION_REF; not repeating the verification"
  fi
  decide false no-match "$PRODUCTION_REF holds no qualified release record for $TARGET_SHA; running the full verification"
fi

tree="$(api "git/commits/$TARGET_SHA" | jq -r .tree.sha)" || tree=""
[[ "$tree" =~ ^[0-9a-f]{40}$ ]] || lookup_failed "Could not resolve the tree of $TARGET_SHA"

runs="$(api "actions/artifacts?name=tested-tree-$tree&per_page=100" | jq -r --argjson repo "$GITHUB_REPOSITORY_ID" \
  '[.artifacts[] | select(.expired == false and .workflow_run.head_repository_id == $repo) | .workflow_run.id] | unique | .[]')" ||
  lookup_failed "Could not list the tested-tree artifacts of $tree"

failed=false
for run in $runs; do
  matched="$(api "actions/runs/$run" | jq -r --arg path "$WORKFLOW_PATH" \
    '.event == "pull_request" and .path == $path and .conclusion == "success"')" || matched=""
  if [ "$matched" = true ]; then
    decide true pr-tree-reused "Tree $tree already passed Check in pull request run $run; not repeating the verification"
  fi
  [ -n "$matched" ] || failed=true
done
[ "$failed" = false ] || lookup_failed "Could not read every run that tested $tree"
decide false no-match "No successful pull request check of tree $tree; running the full verification"

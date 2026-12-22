#!/usr/bin/env bash
# Writes the tree under test to GITHUB_OUTPUT. Outside pull requests, refuses a commit that is not on
# main. In a pull request, writes docs_only=true when every changed path matches DOCS_ONLY_PATTERN.
set -euo pipefail

echo "tree=$(git rev-parse 'HEAD^{tree}')" >>"$GITHUB_OUTPUT"

if [ "$GITHUB_EVENT_NAME" != pull_request ]; then
  git merge-base --is-ancestor HEAD origin/main || {
    echo "::error::$(git rev-parse HEAD) does not belong to main"
    exit 1
  }
  exit 0
fi

[ -n "$DOCS_ONLY_PATTERN" ] || exit 0
# HEAD is the merge commit of the pull request: its first parent is the base branch.
changed="$(git diff --no-renames --name-only HEAD^1 HEAD)" || exit 0
[ -n "$changed" ] || exit 0
other=0
grep -qvE "$DOCS_ONLY_PATTERN" <<<"$changed" || other=$?
# 1 means that no other path exists; 0 found one and 2 is an invalid pattern.
if [ "$other" = 1 ]; then
  echo "docs_only=true" >>"$GITHUB_OUTPUT"
  echo "::notice::Documentation only: the suite runs on main, before any publication"
fi

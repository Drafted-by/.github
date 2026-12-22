#!/usr/bin/env bash
# Writes the tree under test to GITHUB_OUTPUT. Outside pull requests, refuses a commit that is not on
# main.
set -euo pipefail

if [ "$GITHUB_EVENT_NAME" != pull_request ]; then
  git merge-base --is-ancestor HEAD origin/main || {
    echo "::error::$(git rev-parse HEAD) does not belong to main"
    exit 1
  }
fi
echo "tree=$(git rev-parse 'HEAD^{tree}')" >>"$GITHUB_OUTPUT"

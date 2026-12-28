#!/usr/bin/env bash
# Decide whether this run needs the E2E suites, and write `e2e=true|false`
# to $GITHUB_OUTPUT.
#
# Only pull requests can skip, and only when every changed file is Markdown
# or under docs/. Markdown can't change E2E behaviour; the cheap checks that
# do read it (skills plugin tests, template snapshots, lint) live in the
# `test` job, which always runs. Keep this list conservative: a wrong
# "false" silently skips coverage.
#
# Needs a checkout with fetch-depth >= 2: on pull_request, HEAD is the
# merge commit, HEAD^1 the base tip, so HEAD^1..HEAD is the PR's net change.
set -euo pipefail

if [ "${GITHUB_EVENT_NAME:-}" != "pull_request" ]; then
  echo "e2e=true" >> "$GITHUB_OUTPUT"
  exit 0
fi

changed=$(git diff --name-only HEAD^1 HEAD)
echo "Changed files:"
echo "${changed:-<none>}"

if [ -n "$changed" ] && echo "$changed" | grep -qvE '(\.md$|^docs/)'; then
  echo "e2e=true" >> "$GITHUB_OUTPUT"
else
  echo "Docs-only change — E2E suites will be skipped."
  echo "e2e=false" >> "$GITHUB_OUTPUT"
fi

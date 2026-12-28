#!/usr/bin/env bash
# run-suite.sh <consumer-dir> <dev|editor> <jest|e2e|checks> [shard]
# Expects the site from start-site.sh, and UMBRACO_* in the environment.
set -euo pipefail
here=$(cd "$(dirname "$0")/.." && pwd)
dir=$(cd "$1" && pwd)
consumer=$2 suite=$3 shard=${4:-}

case "$suite" in
  jest)
    cd "$dir" && npm test -- --ci --no-coverage --shard="$shard"
    ;;
  e2e)
    cd "$dir"
    npx playwright install chromium
    npm run test:e2e
    ;;
  checks)
    # The checkers load their schema validator from this repo's node_modules.
    [ -d "$here/../../node_modules/@cfworker/json-schema" ] || (cd "$here/../.." && npm ci --ignore-scripts --no-audit --no-fund)
    if [ "$consumer" = dev ]; then
      node "$here/stdio-check.mjs" "$dir" --min-tools 400 \
        --call get-server-information '{}' --call get-document-root '{}' \
        --expect-error get-script-by-path '{"path":"../../server/status"}'
      node "$here/sdk-check.mjs" "$dir" "$UMBRACO_BASE_URL"
    else
      node "$here/stdio-check.mjs" "$dir" --min-tools 100 --call list-document-types '{}'
    fi
    ;;
  *) echo "unknown suite $suite" >&2; exit 2 ;;
esac

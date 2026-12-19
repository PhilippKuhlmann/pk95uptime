#!/bin/sh
# Compares this version with 1.8.0, the last one on Node.js: the same requests and the same database
# for both. Needs Node.js 26 and the tag v1.8.0. Usage: internal/compare/compare.sh [go test flags]
set -eu
cd "$(dirname "$0")/../.."
# Kept between runs, outside the repository.
UPTIME_NODE="${UPTIME_NODE:-${TMPDIR:-/tmp}/pk95uptime-1.8.0}"
export UPTIME_NODE
if [ ! -f "$UPTIME_NODE/dist/web/index.html" ]; then
  mkdir -p "$UPTIME_NODE"
  git archive v1.8.0 | tar -x -C "$UPTIME_NODE"
  (cd "$UPTIME_NODE" && npm ci --no-audit --no-fund && npm run build)
fi
exec go test -count=1 "$@" ./internal/compare

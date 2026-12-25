#!/usr/bin/env bash
# The checks CI runs, for one part or all of them:
#   scripts/check.sh                 everything
#   scripts/check.sh server web      just these
# Parts: server, web, embedder, deploy.
# server needs Docker for its database tests; without it they are skipped.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../v2"

DEPLOY=deploy/stbrn-studios

check_server() {
  # Test against the Postgres image production runs.
  local tag
  tag=$(sed -n 's/^PARADEDB_TAG=//p' "$DEPLOY/.env.example")
  export TEST_PARADEDB_IMAGE="paradedb/paradedb:${tag:?PARADEDB_TAG is missing from $DEPLOY/.env.example}"
  cd server
  pnpm install --frozen-lockfile
  pnpm typecheck
  pnpm test
}

check_web() {
  cd web
  pnpm install --frozen-lockfile
  pnpm typecheck
  pnpm test
  pnpm exec wrangler deploy --dry-run
}

check_embedder() {
  cd embedder
  [ -d .venv ] || python3 -m venv .venv
  .venv/bin/pip install --quiet -r requirements-dev.txt
  .venv/bin/ruff check .
  .venv/bin/ruff format --check .
  .venv/bin/python -m pytest
}

check_deploy() {
  bash -n "$DEPLOY/deploy.sh"
  if command -v shellcheck >/dev/null; then shellcheck --severity=warning "$DEPLOY/deploy.sh" ../scripts/*.sh; fi
  docker compose -f "$DEPLOY/compose.yml" --env-file "$DEPLOY/.env.example" --profile tunnel config --quiet
}

[ $# -gt 0 ] || set -- server web embedder deploy
for part in "$@"; do
  case $part in
    server | web | embedder | deploy) ;;
    *) echo "unknown part: $part (server, web, embedder, deploy)" >&2; exit 2 ;;
  esac
  echo "== $part"
  ("check_$part")
done
echo "== ok"

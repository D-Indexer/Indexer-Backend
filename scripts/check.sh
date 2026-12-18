#!/usr/bin/env sh
# Run the same checks as CI: typecheck, lint, test, bundle build, Docker build.
# Starts the test service containers and exports the DB/IPFS env vars so the
# local run matches CI exactly. CI invokes the same npm scripts.
set -eu

COMPOSE_PROFILE="${COMPOSE_PROFILE:-test}"
COMPOSE_FILE="${COMPOSE_FILE:-docker-compose.yml}"

cleanup() {
  if [ "${KEEP_SERVICES:-0}" != "1" ]; then
    docker compose -f "$COMPOSE_FILE" --profile "$COMPOSE_PROFILE" down >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT INT TERM

echo "==> Starting test service containers (profile: $COMPOSE_PROFILE)"
docker compose -f "$COMPOSE_FILE" --profile "$COMPOSE_PROFILE" up -d --wait

# Env vars for the DB and IPFS suites, matching CI.
export DATABASE_URL="${DATABASE_URL:-postgres://postgres:postgres@localhost:5432/app_test}"
export TEST_DATABASE_URL="${TEST_DATABASE_URL:-$DATABASE_URL}"
export IPFS_API_URL="${IPFS_API_URL:-http://localhost:5001}"
export IPFS_GATEWAY_URL="${IPFS_GATEWAY_URL:-http://localhost:8080}"

echo "==> Typecheck"
npm run typecheck

echo "==> Lint"
npm run lint

echo "==> Test"
npm run test

echo "==> Build"
npm run build

echo "==> Docker build"
npm run docker:build

echo "==> All checks passed"
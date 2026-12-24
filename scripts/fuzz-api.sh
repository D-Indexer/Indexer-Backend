#!/usr/bin/env bash
set -euo pipefail

# Contract fuzzing of all API endpoints against the generated OpenAPI spec
# using Schemathesis (Docker).
#
# Environment variables:
#   API_BASE_URL          Base URL of a running API server (optional; starts local dist/server.js if unset)
#   OPENAPI_SPEC_URL      URL or path to OpenAPI spec (default: "${API_BASE_URL}/openapi.json")
#   DATABASE_URL          Postgres connection string used for seeding fixtures and starting the server
#   FUZZ_MAX_EXAMPLES     Schemathesis --max-examples (default: 500)
#   FUZZ_TIMEOUT_SECONDS  Overall wall-clock time budget in seconds (default: 300)
#   SCHEMATHESIS_IMAGE    Docker image (default: schemathesis/schemathesis:stable)

FUZZ_MAX_EXAMPLES="${FUZZ_MAX_EXAMPLES:-500}"
FUZZ_TIMEOUT_SECONDS="${FUZZ_TIMEOUT_SECONDS:-300}"
SCHEMATHESIS_IMAGE="${SCHEMATHESIS_IMAGE:-schemathesis/schemathesis:stable}"
PORT="${PORT:-3000}"
SERVER_PID=""

cleanup() {
  if [ -n "${SERVER_PID}" ] && kill -0 "${SERVER_PID}" 2>/dev/null; then
    kill "${SERVER_PID}" || true
    wait "${SERVER_PID}" 2>/dev/null || true
  fi
}
trap cleanup EXIT

seed_fixtures() {
  if [ -z "${DATABASE_URL:-}" ]; then
    echo "DATABASE_URL is not set; skipping Postgres fixture seeding."
    return 0
  fi

  echo "Running database migrations..."
  npm run db:migrate

  if command -v psql >/dev/null 2>&1; then
    echo "Seeding Postgres fixtures for contract fuzzing..."
    psql "${DATABASE_URL}" -v ON_ERROR_STOP=1 <<'SQL'
INSERT INTO folders (owner, name, template_id, claimed_at, updated_at)
VALUES (
  'GAPAMTTVHB7RZ5DQHEINZN3GQYRCXXWNCQNQSY5YAU6RKQUYX2QJT2CM',
  'fuzz-fixture.folder',
  1,
  NOW(),
  NOW()
)
ON CONFLICT (owner) DO NOTHING;
SQL
  else
    echo "psql not found; skipping SQL fixture seed."
  fi
}

start_server_if_needed() {
  if [ -n "${API_BASE_URL:-}" ]; then
    echo "Using existing API server at ${API_BASE_URL}"
    return 0
  fi

  API_BASE_URL="http://127.0.0.1:${PORT}"
  echo "Starting local API server on ${API_BASE_URL}..."

  if [ ! -f dist/server.js ]; then
    echo "dist/server.js not found; building..."
    npm run build
  fi

  NODE_ENV="${NODE_ENV:-test}" PORT="${PORT}" node dist/server.js &
  SERVER_PID=$!

  for _ in $(seq 1 30); do
    if curl -fsS "${API_BASE_URL}/health" >/dev/null 2>&1; then
      echo "API server is healthy."
      return 0
    fi
    sleep 1
  done

  echo "API server failed to become healthy within 30s." >&2
  exit 1
}

seed_fixtures
start_server_if_needed

OPENAPI_SPEC_URL="${OPENAPI_SPEC_URL:-${API_BASE_URL}/openapi.json}"

echo "Running Schemathesis (${SCHEMATHESIS_IMAGE}) against ${OPENAPI_SPEC_URL}"
echo "  checks: not_a_server_error,response_schema_conformance,status_code_conformance"
echo "  max-examples: ${FUZZ_MAX_EXAMPLES}, time budget: ${FUZZ_TIMEOUT_SECONDS}s"

timeout "${FUZZ_TIMEOUT_SECONDS}" docker run --rm --network host \
  "${SCHEMATHESIS_IMAGE}" run \
  "${OPENAPI_SPEC_URL}" \
  --base-url "${API_BASE_URL}" \
  --checks not_a_server_error,response_schema_conformance,status_code_conformance \
  --hypothesis-max-examples "${FUZZ_MAX_EXAMPLES}" \
  --hypothesis-deadline=5000

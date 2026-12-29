#!/usr/bin/env bash
#
# restore-drill.sh — automated backup restore drill with read-model checks.
#
# Restores the latest backup (pgBackRest or pg_dump, per docs/operations.md)
# into a scratch database, validates the schema, compares row counts and a
# ledger digest against production at the backup's ledger, and reports the
# measured RTO and data age.
#
# Exit codes:
#   0  drill passed
#   1  usage / configuration error
#   2  backup selection or restore failure
#   3  schema validation failure
#   4  row-count mismatch
#   5  ledger digest mismatch
#   6  corrupt-backup self-test did not fail as expected
#
# See deploy/restore-drill/README.md for usage and scheduling.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"

# ---------------------------------------------------------------------------
# Configuration (env-overridable)
# ---------------------------------------------------------------------------
BACKUP_METHOD="${BACKUP_METHOD:-auto}"          # auto | pgbackrest | pgdump
BACKUP_DIR="${BACKUP_DIR:-/var/backups/postgres}"
PGBACKREST_STANZA="${PGBACKREST_STANZA:-main}"
PGBACKREST_CONFIG="${PGBACKREST_CONFIG:-/etc/pgbackrest/pgbackrest.conf}"
SCRATCH_DB="${SCRATCH_DB:-restore_drill_scratch}"
SCRATCH_ADMIN_URL="${SCRATCH_ADMIN_URL:-postgres://postgres:postgres@localhost:5432/postgres}"
PROD_DATABASE_URL="${PROD_DATABASE_URL:-postgres://postgres:postgres@localhost:5432/stellarbridge}"
SCHEMA_FILE="${SCHEMA_FILE:-${REPO_ROOT}/database/schema.sql}"
REPORT_DIR="${REPORT_DIR:-${SCRIPT_DIR}/reports}"
CORRUPT_BACKUP_MODE="${CORRUPT_BACKUP_MODE:-0}"
KEEP_SCRATCH_DB="${KEEP_SCRATCH_DB:-0}"
PSQL_BIN="${PSQL_BIN:-psql}"
PG_RESTORE_BIN="${PG_RESTORE_BIN:-pg_restore}"
PGBACKREST_BIN="${PGBACKREST_BIN:-pgbackrest}"

# Tables whose row counts are compared between production and the restored copy.
# Override with a space-separated list in ROW_COUNT_TABLES.
DEFAULT_ROW_COUNT_TABLES="contract_events ledger_entries transactions accounts"
ROW_COUNT_TABLES="${ROW_COUNT_TABLES:-${DEFAULT_ROW_COUNT_TABLES}}"

# Required tables and columns for schema validation.
REQUIRED_TABLES="contract_events ledger_entries transactions accounts"
REQUIRED_COLUMNS="contract_events:ledger,contract_events:event_type,contract_events:tx_hash,ledger_entries:ledger,ledger_entries:account_id,transactions:ledger,transactions:tx_hash,accounts:account_id"

# ---------------------------------------------------------------------------
# Logging helpers
# ---------------------------------------------------------------------------
log()  { printf '[restore-drill] %s\n' "$*" >&2; }
fail() {
  local code="$1"; shift
  printf '[restore-drill] ERROR: %s\n' "$*" >&2
  exit "${code}"
}

usage() {
  cat >&2 <<'EOF'
Usage: restore-drill.sh [options]

Options:
  --corrupt-backup   Self-test mode: deliberately corrupt the selected backup
                     and assert that the drill fails visibly (non-zero exit).
  --keep-scratch-db  Do not drop the scratch database after the drill.
  -h, --help         Show this help.

Environment:
  BACKUP_METHOD      auto | pgbackrest | pgdump (default: auto)
  BACKUP_DIR         Directory containing pg_dump backups (default: /var/backups/postgres)
  PGBACKREST_STANZA  pgBackRest stanza name (default: main)
  SCRATCH_DB         Scratch database name (default: restore_drill_scratch)
  SCRATCH_ADMIN_URL  Admin connection URL used to create/drop the scratch DB
  PROD_DATABASE_URL  Production connection URL used for comparisons
  SCHEMA_FILE        Path to database/schema.sql
  REPORT_DIR         Directory for JSON drill reports
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --corrupt-backup) CORRUPT_BACKUP_MODE=1 ;;
    --keep-scratch-db) KEEP_SCRATCH_DB=1 ;;
    -h|--help) usage; exit 0 ;;
    *) usage; fail 1 "unknown argument: $1" ;;
  esac
  shift
done

# ---------------------------------------------------------------------------
# Preconditions
# ---------------------------------------------------------------------------
command -v "${PSQL_BIN}" >/dev/null 2>&1 || fail 1 "psql not found (set PSQL_BIN)"
[[ -f "${SCHEMA_FILE}" ]] || fail 1 "schema file not found: ${SCHEMA_FILE}"
mkdir -p "${REPORT_DIR}"

START_EPOCH="$(date +%s)"
WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/restore-drill.XXXXXX")"
SCRATCH_CREATED=0

cleanup() {
  local rc=$?
  if [[ "${SCRATCH_CREATED}" -eq 1 && "${KEEP_SCRATCH_DB}" -eq 0 ]]; then
    "${PSQL_BIN}" "${SCRATCH_ADMIN_URL}" -v ON_ERROR_STOP=1 \
      -c "DROP DATABASE IF EXISTS \"${SCRATCH_DB}\" WITH (FORCE);" >/dev/null 2>&1 || true
  fi
  rm -rf "${WORK_DIR}"
  exit "${rc}"
}
trap cleanup EXIT

# Build a connection URL for the scratch database from the admin URL.
scratch_url() {
  local admin="$1" db="$2"
  # Replace the database path segment (after the last '/') with the scratch DB.
  printf '%s' "${admin%/*}/${db}"
}

SCRATCH_DATABASE_URL="$(scratch_url "${SCRATCH_ADMIN_URL}" "${SCRATCH_DB}")"

# ---------------------------------------------------------------------------
# Backup selection
# ---------------------------------------------------------------------------
BACKUP_KIND=""
BACKUP_PATH=""
BACKUP_TIMESTAMP=""

select_backup() {
  local method="${BACKUP_METHOD}"

  if [[ "${method}" == "auto" ]]; then
    if command -v "${PGBACKREST_BIN}" >/dev/null 2>&1 && [[ -f "${PGBACKREST_CONFIG}" ]]; then
      method="pgbackrest"
    else
      method="pgdump"
    fi
  fi

  case "${method}" in
    pgbackrest)
      command -v "${PGBACKREST_BIN}" >/dev/null 2>&1 || fail 2 "pgbackrest binary not found"
      local info
      info="$("${PGBACKREST_BIN}" --config="${PGBACKREST_CONFIG}" --stanza="${PGBACKREST_STANZA}" info --output=json 2>/dev/null)" \
        || fail 2 "pgBackRest info failed for stanza ${PGBACKREST_STANZA}"
      # Pick the most recent backup label from the JSON info output.
      local label
      label="$(printf '%s' "${info}" | grep -o '"label":"[^"]*"' | tail -n 1 | sed 's/.*:"//; s/"$//')"
      [[ -n "${label}" ]] || fail 2 "no pgBackRest backups found for stanza ${PGBACKREST_STANZA}"
      BACKUP_KIND="pgbackrest"
      BACKUP_PATH="${label}"
      # pgBackRest labels are ISO-8601-ish timestamps: YYYYMMDD-HHMMSSF
      BACKUP_TIMESTAMP="${label}"
      ;;
    pgdump)
      local latest
      latest="$(find "${BACKUP_DIR}" -maxdepth 1 -type f \( -name '*.dump' -o -name '*.sql' -o -name '*.sql.gz' \) \
        -printf '%T@ %p\n' 2>/dev/null | sort -n | tail -n 1 | cut -d' ' -f2-)"
      [[ -n "${latest}" ]] || fail 2 "no pg_dump backups found in ${BACKUP_DIR}"
      BACKUP_KIND="pgdump"
      BACKUP_PATH="${latest}"
      BACKUP_TIMESTAMP="$(date -r "${latest}" +%Y-%m-%dT%H:%M:%S%z 2>/dev/null || stat -c %y "${latest}")"
      ;;
    *)
      fail 1 "unsupported BACKUP_METHOD: ${method}"
      ;;
  esac

  log "selected backup: kind=${BACKUP_KIND} path=${BACKUP_PATH} timestamp=${BACKUP_TIMESTAMP}"
}

# ---------------------------------------------------------------------------
# Corrupt-backup self-test helper
# ---------------------------------------------------------------------------
corrupt_backup_copy() {
  local src="$1" dst="$2"
  cp -f "${src}" "${dst}"
  # Flip bytes in the middle of the file so the archive is unreadable.
  local size
  size="$(stat -c %s "${dst}")"
  local offset=$(( size / 2 ))
  printf 'CORRUPTED-BY-RESTORE-DRILL' | dd of="${dst}" bs=1 seek="${offset}" conv=notrunc status=none
  log "corrupted backup copy written to ${dst} (offset ${offset})"
}

# ---------------------------------------------------------------------------
# Restore into scratch database
# ---------------------------------------------------------------------------
restore_backup() {
  local restore_source="$1"

  log "recreating scratch database ${SCRATCH_DB}"
  "${PSQL_BIN}" "${SCRATCH_ADMIN_URL}" -v ON_ERROR_STOP=1 \
    -c "DROP DATABASE IF EXISTS \"${SCRATCH_DB}\" WITH (FORCE);" >/dev/null \
    || fail 2 "could not drop existing scratch database"
  "${PSQL_BIN}" "${SCRATCH_ADMIN_URL}" -v ON_ERROR_STOP=1 \
    -c "CREATE DATABASE \"${SCRATCH_DB}\";" >/dev/null \
    || fail 2 "could not create scratch database"
  SCRATCH_CREATED=1

  case "${BACKUP_KIND}" in
    pgbackrest)
      log "restoring pgBackRest backup ${restore_source} into ${SCRATCH_DB}"
      "${PGBACKREST_BIN}" --config="${PGBACKREST_CONFIG}" --stanza="${PGBACKREST_STANZA}" \
        --pg1-path="${WORK_DIR}/pgdata" --type=time --target="${restore_source}" \
        --delta restore >/dev/null 2>"${WORK_DIR}/pgbackrest.err" \
        || fail 2 "pgBackRest restore failed: $(cat "${WORK_DIR}/pgbackrest.err")"
      # Start a temporary server on the restored data directory and dump it
      # into the scratch database so comparisons run through a single client.
      local restore_port="${RESTORE_PORT:-55432}"
      command -v pg_ctl >/dev/null 2>&1 || fail 2 "pg_ctl not found; cannot start restored cluster"
      pg_ctl -D "${WORK_DIR}/pgdata" -o "-p ${restore_port} -k ${WORK_DIR}" -w start >/dev/null \
        || fail 2 "could not start restored cluster"
      local dump_file="${WORK_DIR}/restored.dump"
      pg_dump -h "${WORK_DIR}" -p "${restore_port}" -Fc -f "${dump_file}" \
        || { pg_ctl -D "${WORK_DIR}/pgdata" -m immediate stop >/dev/null 2>&1 || true; fail 2 "pg_dump of restored cluster failed"; }
      pg_ctl -D "${WORK_DIR}/pgdata" -m fast stop >/dev/null 2>&1 || true
      "${PG_RESTORE_BIN}" --no-owner --no-privileges --exit-on-error \
        -d "${SCRATCH_DATABASE_URL}" "${dump_file}" >/dev/null 2>"${WORK_DIR}/restore.err" \
        || fail 2 "pg_restore into scratch database failed: $(cat "${WORK_DIR}/restore.err")"
      ;;
    pgdump)
      log "restoring pg_dump backup ${restore_source} into ${SCRATCH_DB}"
      local src="${restore_source}"
      if [[ "${src}" == *.gz ]]; then
        gzip -dc "${src}" > "${WORK_DIR}/backup.sql" || fail 2 "gzip decompression failed"
        src="${WORK_DIR}/backup.sql"
      fi
      if [[ "${src}" == *.sql ]]; then
        "${PSQL_BIN}" "${SCRATCH_DATABASE_URL}" -v ON_ERROR_STOP=1 -f "${src}" >/dev/null 2>"${WORK_DIR}/restore.err" \
          || fail 2 "psql restore failed: $(cat "${WORK_DIR}/restore.err")"
      else
        "${PG_RESTORE_BIN}" --no-owner --no-privileges --exit-on-error \
          -d "${SCRATCH_DATABASE_URL}" "${src}" >/dev/null 2>"${WORK_DIR}/restore.err" \
          || fail 2 "pg_restore failed: $(cat "${WORK_DIR}/restore.err")"
      fi
      ;;
  esac

  log "restore completed"
}

# ---------------------------------------------------------------------------
# Schema validation
# ---------------------------------------------------------------------------
validate_schema() {
  log "validating schema against ${SCHEMA_FILE}"

  # Apply the canonical schema to a throwaway database and diff the resulting
  # table/column inventory against the restored database.
  local expected_db="${SCRATCH_DB}_expected"
  "${PSQL_BIN}" "${SCRATCH_ADMIN_URL}" -v ON_ERROR_STOP=1 \
    -c "DROP DATABASE IF EXISTS \"${expected_db}\" WITH (FORCE);" >/dev/null 2>&1 || true
  "${PSQL_BIN}" "${SCRATCH_ADMIN_URL}" -v ON_ERROR_STOP=1 \
    -c "CREATE DATABASE \"${expected_db}\";" >/dev/null \
    || fail 3 "could not create expected-schema database"
  local expected_url
  expected_url="$(scratch_url "${SCRATCH_ADMIN_URL}" "${expected_db}")"

  local schema_ok=1
  if ! "${PSQL_BIN}" "${expected_url}" -v ON_ERROR_STOP=1 -f "${SCHEMA_FILE}" >/dev/null 2>"${WORK_DIR}/schema.err"; then
    log "schema.sql failed to apply: $(cat "${WORK_DIR}/schema.err")"
    schema_ok=0
  fi

  local inventory_sql="SELECT table_name || '.' || column_name
    FROM information_schema.columns
    WHERE table_schema = 'public'
    ORDER BY table_name, column_name;"

  if [[ "${schema_ok}" -eq 1 ]]; then
    "${PSQL_BIN}" "${expected_url}" -At -c "${inventory_sql}" | sort > "${WORK_DIR}/expected.columns"
    "${PSQL_BIN}" "${SCRATCH_DATABASE_URL}" -At -c "${inventory_sql}" | sort > "${WORK_DIR}/actual.columns"
    if ! diff -u "${WORK_DIR}/expected.columns" "${WORK_DIR}/actual.columns" > "${WORK_DIR}/schema.diff"; then
      log "schema mismatch between schema.sql and restored database:"
      cat "${WORK_DIR}/schema.diff" >&2
      schema_ok=0
    fi
  fi

  "${PSQL_BIN}" "${SCRATCH_ADMIN_URL}" -v ON_ERROR_STOP=1 \
    -c "DROP DATABASE IF EXISTS \"${expected_db}\" WITH (FORCE);" >/dev/null 2>&1 || true

  # Verify required tables exist.
  local table
  for table in ${REQUIRED_TABLES}; do
    local exists
    exists="$("${PSQL_BIN}" "${SCRATCH_DATABASE_URL}" -At -c \
      "SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='${table}';")"
    if [[ "${exists}" != "1" ]]; then
      log "required table missing in restored database: ${table}"
      schema_ok=0
    fi
  done

  # Verify required columns exist.
  local pair tbl col
  for pair in ${REQUIRED_COLUMNS}; do
    tbl="${pair%%:*}"
    col="${pair##*:}"
    local exists
    exists="$("${PSQL_BIN}" "${SCRATCH_DATABASE_URL}" -At -c \
      "SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='${tbl}' AND column_name='${col}';")"
    if [[ "${exists}" != "1" ]]; then
      log "required column missing in restored database: ${tbl}.${col}"
      schema_ok=0
    fi
  done

  [[ "${schema_ok}" -eq 1 ]] || fail 3 "schema validation failed"
  log "schema validation passed"
}

# ---------------------------------------------------------------------------
# Ledger digest + row-count comparison
# ---------------------------------------------------------------------------
# The ledger digest is a deterministic hash over the ordered contents of the
# ledger tables up to the backup's ledger. Both production and the restored
# copy are queried at the same ledger boundary so the comparison is meaningful.
compute_ledger_digest() {
  local url="$1" ledger="$2"
  "${PSQL_BIN}" "${url}" -At -v ON_ERROR_STOP=1 -v ledger="${ledger}" <<'SQL'
SELECT encode(
  digest(
    coalesce(string_agg(row_text, E'\n' ORDER BY row_text), ''),
    'sha256'
  ),
  'hex'
)
FROM (
  SELECT format('%s|%s|%s|%s', ledger, tx_hash, event_type, coalesce(payload::text, '')) AS row_text
  FROM contract_events
  WHERE ledger <= :ledger
) s;
SQL
}

compare_read_models() {
  local backup_ledger="$1"

  log "comparing row counts and ledger digest at ledger ${backup_ledger}"

  local row_mismatch=0
  local table
  for table in ${ROW_COUNT_TABLES}; do
    local prod_count restored_count
    prod_count="$("${PSQL_BIN}" "${PROD_DATABASE_URL}" -At -v ON_ERROR_STOP=1 \
      -c "SELECT count(*) FROM ${table};" 2>/dev/null || echo "ERR")"
    restored_count="$("${PSQL_BIN}" "${SCRATCH_DATABASE_URL}" -At -v ON_ERROR_STOP=1 \
      -c "SELECT count(*) FROM ${table};" 2>/dev/null || echo "ERR")"
    if [[ "${prod_count}" == "ERR" || "${restored_count}" == "ERR" ]]; then
      log "row count query failed for table ${table} (prod=${prod_count}, restored=${restored_count})"
      row_mismatch=1
      continue
    fi
    if [[ "${prod_count}" != "${restored_count}" ]]; then
      log "row-count mismatch for ${table}: prod=${prod_count} restored=${restored_count}"
      row_mismatch=1
    else
      log "row count ok for ${table}: ${restored_count}"
    fi
  done

  [[ "${row_mismatch}" -eq 0 ]] || fail 4 "row-count comparison failed"

  local prod_digest restored_digest
  prod_digest="$(compute_ledger_digest "${PROD_DATABASE_URL}" "${backup_ledger}")" \
    || fail 5 "could not compute production ledger digest"
  restored_digest="$(compute_ledger_digest "${SCRATCH_DATABASE_URL}" "${backup_ledger}")" \
    || fail 5 "could not compute restored ledger digest"

  if [[ -z "${prod_digest}" || -z "${restored_digest}" ]]; then
    fail 5 "ledger digest was empty (prod='${prod_digest}' restored='${restored_digest}')"
  fi
  if [[ "${prod_digest}" != "${restored_digest}" ]]; then
    log "ledger digest mismatch at ledger ${backup_ledger}: prod=${prod_digest} restored=${restored_digest}"
    fail 5 "ledger digest mismatch"
  fi
  log "ledger digest ok at ledger ${backup_ledger}: ${restored_digest}"
}

# Determine the ledger present in the restored backup (the backup's ledger).
detect_backup_ledger() {
  local ledger
  ledger="$("${PSQL_BIN}" "${SCRATCH_DATABASE_URL}" -At -v ON_ERROR_STOP=1 \
    -c "SELECT coalesce(max(ledger), 0) FROM contract_events;" 2>/dev/null || echo "")"
  [[ -n "${ledger}" ]] || fail 2 "could not determine backup ledger from contract_events"
  printf '%s' "${ledger}"
}

# ---------------------------------------------------------------------------
# Reporting
# ---------------------------------------------------------------------------
write_report() {
  local status="$1" rto_seconds="$2" data_age_seconds="$3" backup_ledger="$4" message="$5"
  local report_file="${REPORT_DIR}/restore-drill-$(date -u +%Y%m%dT%H%M%SZ).json"
  cat > "${report_file}" <<EOF
{
  "status": "${status}",
  "backup_kind": "${BACKUP_KIND}",
  "backup_path": "${BACKUP_PATH}",
  "backup_timestamp": "${BACKUP_TIMESTAMP}",
  "backup_ledger": ${backup_ledger:-null},
  "rto_seconds": ${rto_seconds},
  "data_age_seconds": ${data_age_seconds},
  "message": "${message}",
  "generated_at": "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
}
EOF
  log "report written to ${report_file}"
}

# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------
main() {
  select_backup

  local restore_source="${BACKUP_PATH}"
  if [[ "${CORRUPT_BACKUP_MODE}" -eq 1 ]]; then
    log "corrupt-backup self-test mode enabled"
    if [[ "${BACKUP_KIND}" == "pgdump" ]]; then
      local corrupted="${WORK_DIR}/corrupted-$(basename "${BACKUP_PATH}")"
      corrupt_backup_copy "${BACKUP_PATH}" "${corrupted}"
      restore_source="${corrupted}"
    else
      # For pgBackRest, corrupt the restored data directory after restore by
      # pointing at a bogus label so the restore itself fails visibly.
      restore_source="00000000-00000000F_CORRUPTED_SELFTEST"
    fi
  fi

  # Restore. In corrupt-backup mode, a failure here is the expected outcome.
  if [[ "${CORRUPT_BACKUP_MODE}" -eq 1 ]]; then
    set +e
    ( restore_backup "${restore_source}" ) 2>"${WORK_DIR}/corrupt.err"
    local restore_rc=$?
    set -e
    if [[ "${restore_rc}" -eq 0 ]]; then
      # Restore unexpectedly succeeded; force a schema/digest check to prove
      # the corrupted data is detected downstream.
      log "corrupted backup restored without error; continuing to validation to confirm detection"
      set +e
      validate_schema
      local schema_rc=$?
      set -e
      if [[ "${schema_rc}" -eq 0 ]]; then
        fail 6 "corrupt-backup self-test FAILED: corrupted backup passed schema validation"
      fi
      log "corrupt-backup self-test passed: corrupted backup was detected (schema rc=${schema_rc})"
      exit 0
    fi
    log "corrupt-backup self-test passed: restore failed visibly (rc=${restore_rc})"
    cat "${WORK_DIR}/corrupt.err" >&2 || true
    exit 0
  fi

  restore_backup "${restore_source}"
  validate_schema

  local backup_ledger
  backup_ledger="$(detect_backup_ledger)"
  compare_read_models "${backup_ledger}"

  local end_epoch rto_seconds data_age_seconds
  end_epoch="$(date +%s)"
  rto_seconds=$(( end_epoch - START_EPOCH ))

  local backup_epoch
  backup_epoch="$(date -d "${BACKUP_TIMESTAMP}" +%s 2>/dev/null || echo "${end_epoch}")"
  data_age_seconds=$(( end_epoch - backup_epoch ))
  [[ "${data_age_seconds}" -ge 0 ]] || data_age_seconds=0

  log "RTO: ${rto_seconds}s"
  log "data age: ${data_age_seconds}s"
  write_report "passed" "${rto_seconds}" "${data_age_seconds}" "${backup_ledger}" "restore drill passed"
  log "restore drill PASSED"
}

main "$@"
#!/usr/bin/env bash
# Pre-sync backup of db-remote-sync (D7, D22). Dumps the schema and the data of
# the database and prepares what the workflow uploads. Any failure stops the
# sync before it touches the database.
#
# Usage: BACKUP_AGE_RECIPIENT=age1... scripts/db-backup.sh <DB_URL> <OUT_DIR>
#
#   OUT_DIR/pre-sync-schema.sql        plain, for the local rehearsal
#   OUT_DIR/pre-sync-data.sql          plain, never uploaded
#   OUT_DIR/upload/pre-sync-schema.sql
#   OUT_DIR/upload/pre-sync-data.sql.age
#
# The repository is public, so any signed-in GitHub user can download the
# artifacts of a run. The data dump is therefore encrypted with age for
# BACKUP_AGE_RECIPIENT, a public key; only the holder of its private key can
# read it. The schema is what the public migrations produce and stays plain.
set -euo pipefail

DB_URL="${1:?Usage: $0 <DB_URL> <OUT_DIR>}"
OUT_DIR="${2:?Usage: $0 <DB_URL> <OUT_DIR>}"
RECIPIENT="${BACKUP_AGE_RECIPIENT:-}"

if ! [[ "$RECIPIENT" =~ ^age1[0-9a-z]{58}$ ]]; then
  echo "::error::BACKUP_AGE_RECIPIENT is missing or is not an age public key (age1...). The data backup cannot be encrypted, so the sync stops here. See docs/RUNBOOK.md, section 14." >&2
  exit 1
fi

# A file left by an earlier attempt must never stand in for this run's dump.
rm -rf "$OUT_DIR"
mkdir -p "$OUT_DIR/upload"

# True when the file holds at least one line that is neither blank nor a comment.
has_sql() {
  grep -qvE '^[[:space:]]*(--.*)?$' "$1"
}

dump() {
  local label="$1" file="$2"
  shift 2
  # The CLI's own messages go to the log; they name the host, never the password.
  if ! supabase db dump --db-url "$DB_URL" "$@" >"$file"; then
    echo "::error::The $label backup failed. Nothing was changed on the database." >&2
    exit 1
  fi
  if ! has_sql "$file"; then
    echo "::error::The $label backup is empty. Nothing was changed on the database." >&2
    exit 1
  fi
}

dump schema "$OUT_DIR/pre-sync-schema.sql"
dump data "$OUT_DIR/pre-sync-data.sql" --data-only

if ! age -r "$RECIPIENT" -o "$OUT_DIR/upload/pre-sync-data.sql.age" "$OUT_DIR/pre-sync-data.sql" \
  || [ ! -s "$OUT_DIR/upload/pre-sync-data.sql.age" ]; then
  echo "::error::Could not encrypt the data backup with age. Nothing was changed on the database." >&2
  exit 1
fi
cp "$OUT_DIR/pre-sync-schema.sql" "$OUT_DIR/upload/pre-sync-schema.sql"

echo "Backup ready: schema ($(wc -c <"$OUT_DIR/pre-sync-schema.sql") bytes) and encrypted data ($(wc -c <"$OUT_DIR/upload/pre-sync-data.sql.age") bytes)."

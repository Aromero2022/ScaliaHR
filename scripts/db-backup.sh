#!/usr/bin/env bash
# Pre-sync backup of db-remote-sync (D7, D22). Dumps the schema and the data of
# the database and prepares what the workflow uploads. Any failure stops the
# sync before it touches the database.
#
# Usage: BACKUP_AGE_RECIPIENT=age1... scripts/db-backup.sh <DB_URL> <OUT_DIR>
#
#   OUT_DIR/pre-sync-schema.sql            plain, for the local rehearsal; never uploaded
#   OUT_DIR/upload/pre-sync-schema.sql.age
#   OUT_DIR/upload/pre-sync-data.sql.age
#
# The repository is public, so any signed-in GitHub user can download the
# artifacts of a run. Both dumps are therefore encrypted with age for
# BACKUP_AGE_RECIPIENT, a public key; only the holder of its private key can
# read them. The data dump carries the rows of auth (emails, password hashes),
# and a schema changed by hand on the hosted database, such as a webhook
# trigger with its headers, can carry a token. The plain data dump is deleted
# as soon as it is encrypted.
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

# dump <label> <file> <pattern> [db dump flags]: the dump must succeed and hold
# a line matching the pattern. The CLI wraps every dump in SET statements, so
# "not empty" proves nothing: a schema dump must create a table, and a data
# dump must reach pg_dump's closing line.
dump() {
  local label="$1" file="$2" pattern="$3"
  shift 3
  # The CLI's own messages go to the log; they can name the host.
  if ! supabase db dump --db-url "$DB_URL" "$@" >"$file"; then
    echo "::error::The $label backup failed. Nothing was changed on the database." >&2
    exit 1
  fi
  if ! grep -qE "$pattern" "$file"; then
    echo "::error::The $label backup is empty or incomplete. Nothing was changed on the database." >&2
    exit 1
  fi
}

encrypt() {
  local label="$1" file="$2" out
  out="$OUT_DIR/upload/$(basename "$file").age"
  if ! age -r "$RECIPIENT" -o "$out" "$file" || [ ! -s "$out" ]; then
    echo "::error::Could not encrypt the $label backup with age. Nothing was changed on the database." >&2
    exit 1
  fi
}

dump schema "$OUT_DIR/pre-sync-schema.sql" '^CREATE TABLE '
dump data "$OUT_DIR/pre-sync-data.sql" '^-- PostgreSQL database dump complete' --data-only

encrypt schema "$OUT_DIR/pre-sync-schema.sql"
encrypt data "$OUT_DIR/pre-sync-data.sql"
rm -f "$OUT_DIR/pre-sync-data.sql"

echo "Backup ready: schema ($(wc -c <"$OUT_DIR/upload/pre-sync-schema.sql.age") bytes) and data ($(wc -c <"$OUT_DIR/upload/pre-sync-data.sql.age") bytes), both encrypted."

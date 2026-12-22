#!/usr/bin/env bash
# Read-only detector of schema drift (D22, note of 2026-12-22): compares the
# migrations of this checkout with the history of a hosted database. It reads
# one table and never writes.
#
# Usage: DB_READONLY_URL=postgresql://db_drift_reader... scripts/db-drift-check.sh
#
# Exit status:
#   0  the database has exactly the migrations of this checkout
#   1  the database is behind: migrations are pending
#   2  the database has a migration this checkout lacks: do not sync
#   3  it could not tell (credential missing, connection failed, odd answer)
set -uo pipefail

MIGRATIONS_DIR="${SUPABASE_WORKDIR:-.}/supabase/migrations"

if [ -z "${DB_READONLY_URL:-}" ]; then
  echo "::error::The read-only credential is missing: secret SUPABASE_DB_READONLY_URL of the environment remote-db-check. See docs/RUNBOOK.md, section 14." >&2
  exit 3
fi

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

# psql's own errors name the host and the user, and the logs of this
# repository are public: they stay in a file and only a category is printed.
PSQL_STATUS=0
PGCONNECT_TIMEOUT=15 psql "$DB_READONLY_URL" -X -q -t -A -v ON_ERROR_STOP=1 \
  -c "BEGIN TRANSACTION READ ONLY; SELECT version FROM supabase_migrations.schema_migrations; COMMIT;" \
  >"$WORK/remote.raw" 2>"$WORK/psql.err" || PSQL_STATUS=$?
if [ "$PSQL_STATUS" -ne 0 ]; then
  if grep -qiE 'authentication|password|tenant or user not found' "$WORK/psql.err"; then
    CAUSE="authentication failed"
  elif grep -qiE 'statement timeout' "$WORK/psql.err"; then
    CAUSE="the query timed out"
  elif grep -qiE 'permission denied' "$WORK/psql.err"; then
    CAUSE="permission denied"
  elif grep -qiE 'does not exist' "$WORK/psql.err"; then
    CAUSE="the history table or the role does not exist"
  elif grep -qiE 'too many connections' "$WORK/psql.err"; then
    CAUSE="too many connections for the role"
  elif grep -qiE 'unreachable|timeout|timed out|could not connect|could not translate|refused' "$WORK/psql.err"; then
    CAUSE="could not connect"
  else
    CAUSE="the query failed"
  fi
  echo "::error::Could not read the migration history ($CAUSE; psql exit $PSQL_STATUS). See docs/RUNBOOK.md, section 14." >&2
  exit 3
fi

sed '/^[[:space:]]*$/d' "$WORK/remote.raw" | LC_ALL=C sort -u >"$WORK/remote" || exit 3
if [ ! -s "$WORK/remote" ]; then
  echo "::error::The migration history is empty or unreadable. Refusing to call it drift; check the database by hand." >&2
  exit 3
fi
if grep -qvE '^[0-9]+$' "$WORK/remote"; then
  echo "::error::The migration history holds a value that is not a version. Check the database by hand." >&2
  exit 3
fi

find "$MIGRATIONS_DIR" -maxdepth 1 -name '*.sql' -printf '%f\n' | LC_ALL=C sort >"$WORK/files"
sed 's/_.*//' "$WORK/files" | LC_ALL=C sort -u >"$WORK/local"
if [ ! -s "$WORK/local" ]; then
  echo "::error::No migrations found in $MIGRATIONS_DIR." >&2
  exit 3
fi

UNKNOWN="$(LC_ALL=C comm -13 "$WORK/local" "$WORK/remote")" || exit 3
MISSING="$(LC_ALL=C comm -23 "$WORK/local" "$WORK/remote")" || exit 3

if [ -n "$UNKNOWN" ]; then
  echo "::error::The database has $(wc -l <<<"$UNKNOWN") migration(s) that are not in main. Do not sync: find out where they came from first. A run for an older commit of main also sees newer migrations this way (docs/RUNBOOK.md, section 14)." >&2
  printf '%s\n' "$UNKNOWN"
  exit 2
fi

if [ -n "$MISSING" ]; then
  echo "::error::The database is behind main by $(wc -l <<<"$MISSING") migration(s). Approve the pending DB Dev Sync run, or run DB Remote Sync (dev, production)." >&2
  while IFS= read -r version; do
    grep -E "^${version}_" "$WORK/files"
  done <<<"$MISSING"
  exit 1
fi

# Only the history is compared: a sync that applied the migrations and failed
# in a later step still needs its own re-run.
echo "Remote is up to date: $(wc -l <"$WORK/local") migrations."

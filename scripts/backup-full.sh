#!/usr/bin/env bash
# Full logical backup of the LOCAL Supabase database (D23). Writes a directory
# <backup-root>/full-<UTC time>/ with:
#   app.dump       schemas public, pgboss and ops: structure, data and grants
#   platform.dump  data of the accounts (auth.users, identities, MFA factors,
#                  recovery codes, passkeys) and of the migration history
#   cross-schema.sql  triggers of other schemas' tables that call a function of
#                  public, pgboss or ops
#   files/<key>    the bytes of every stored file not yet purged (D75, PR 7a),
#   files.json     with its key, SHA-256 and size
#   manifest.json  schema version, time and SHA-256 of the four files above
# Sessions and one-time tokens are left out: after a restore everybody signs in
# again. pg_dump runs inside the database container, so its version always
# matches the server.
#
# Manifest version 3 (D75): both dumps and the list of files come from one
# snapshot, exported by a psql session that also holds the bucket's advisory
# lock until every file is copied, so the storage sweep (which takes the same
# lock) never purges a file the dump still holds live. The storage endpoint
# comes from STORAGE_S3_* or `supabase status` (local stack only), and
# @scaliahr/storage must be built first (npm run build -w @scaliahr/storage).
#
# Usage: scripts/backup-full.sh [backup-root]   (default: .backups, git-ignored)
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"
# shellcheck source=scripts/lib/local-db-container.sh
source scripts/lib/local-db-container.sh

ROOT="${1:-.backups}"
DB="$(local_db_container)"
local_storage_env
STAMP="$(date -u +%Y-%m-%dT%H-%M-%SZ)"
OUT="${ROOT}/full-${STAMP}"
# The storage sweep's lock (apps/worker/src/storage-sweep.ts).
LOCK_KEY="hashtextextended('scaliahr.tenant-files', 0)"

umask 077
mkdir -p "$OUT"

# The session that holds the lock and the snapshot. Its errors come out on its stdout, where the
# checks below refuse them; if this script stops, its input closes and psql rolls back and unlocks.
coproc SNAPSHOT { docker exec -i "$DB" psql -U supabase_admin -d postgres -X -q -At -v ON_ERROR_STOP=1 2>&1; }
# Bash unsets SNAPSHOT_PID once the session ends.
SESSION_PID=$SNAPSHOT_PID
printf '%s\n' "SET lock_timeout = '10min';" "SELECT 'locked' FROM (SELECT pg_advisory_lock(${LOCK_KEY})) l;" >&"${SNAPSHOT[1]}"
read -r reply <&"${SNAPSHOT[0]}" || reply=""
[ "$reply" = "locked" ] || { echo "::error::could not take the bucket's lock: ${reply}" >&2; exit 1; }
printf '%s\n' "BEGIN ISOLATION LEVEL REPEATABLE READ;" "SELECT pg_export_snapshot();" >&"${SNAPSHOT[1]}"
read -r SNAPSHOT_ID <&"${SNAPSHOT[0]}" || SNAPSHOT_ID=""
[[ "$SNAPSHOT_ID" =~ ^[0-9A-F]+-[0-9A-F]+-[0-9]+$ ]] || { echo "::error::could not export a snapshot: ${SNAPSHOT_ID}" >&2; exit 1; }

docker exec "$DB" pg_dump -U supabase_admin -d postgres -Fc --snapshot="$SNAPSHOT_ID" \
  -n public -n pgboss -n ops > "$OUT/app.dump"
docker exec "$DB" pg_dump -U supabase_admin -d postgres -Fc --data-only --snapshot="$SNAPSHOT_ID" \
  -t auth.users -t auth.identities -t auth.mfa_factors -t auth.mfa_recovery_code_sets \
  -t auth.webauthn_credentials -t supabase_migrations.schema_migrations > "$OUT/platform.dump"

# The files the dump holds live, read in the same snapshot, then copied while the lock holds.
printf '%s\n' "COPY (SELECT key, sha256, byte_size FROM public.stored_files WHERE purged_at IS NULL ORDER BY key) TO STDOUT;" \
  "SELECT 'end-of-files';" >&"${SNAPSHOT[1]}"
LIST="$OUT/files.list"
: > "$LIST"
while :; do
  read -r line <&"${SNAPSHOT[0]}" || { echo "::error::the snapshot session ended while listing the files" >&2; exit 1; }
  [ "$line" = "end-of-files" ] && break
  printf '%s\n' "$line" >> "$LIST"
done
node scripts/storage-snapshot.mjs backup "$OUT" < "$LIST"
rm -f "$LIST"
printf '%s\n' "COMMIT;" "SELECT pg_advisory_unlock(${LOCK_KEY});" >&"${SNAPSHOT[1]}"
exec {SNAPSHOT[1]}>&-
wait "$SESSION_PID"

# Triggers on tables outside the three schemas whose function lives in them, such as
# record_password_change on auth.users (D68). The restore's DROP SCHEMA ... CASCADE takes them
# with their function, and app.dump does not hold them: they belong to the other table.
# search_path is empty so every name comes out schema-qualified; clones on partitions
# (tgparentid) come back with their parent. Triggers are the only such dependents handled: if a
# migration adds another kind outside the three schemas (a view, a policy on an auth table),
# backup.test.ts's structure comparison fails.
docker exec "$DB" psql -U supabase_admin -d postgres -X -q -At -v ON_ERROR_STOP=1 -c "
  SET search_path = '';
  SELECT pg_catalog.pg_get_triggerdef(t.oid) || ';'
    FROM pg_catalog.pg_trigger t
    JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid
    JOIN pg_catalog.pg_namespace cn ON cn.oid = c.relnamespace
    JOIN pg_catalog.pg_proc p ON p.oid = t.tgfoid
    JOIN pg_catalog.pg_namespace pn ON pn.oid = p.pronamespace
   WHERE NOT t.tgisinternal
     AND t.tgparentid = 0
     AND cn.nspname NOT IN ('public', 'pgboss', 'ops')
     AND pn.nspname IN ('public', 'pgboss', 'ops')
   ORDER BY 1" > "$OUT/cross-schema.sql"

SCHEMA_VERSION="$(docker exec "$DB" psql -U supabase_admin -d postgres -X -At \
  -c "SELECT max(version) FROM supabase_migrations.schema_migrations")"

cat > "$OUT/manifest.json" <<EOF
{
  "format": "scaliahr.full-backup",
  "version": 3,
  "schemaVersion": "${SCHEMA_VERSION}",
  "createdAt": "$(date -u +%Y-%m-%dT%H:%M:%SZ)",
  "files": {
    "app.dump": "$(sha256_of "$OUT/app.dump")",
    "platform.dump": "$(sha256_of "$OUT/platform.dump")",
    "cross-schema.sql": "$(sha256_of "$OUT/cross-schema.sql")",
    "files.json": "$(sha256_of "$OUT/files.json")"
  }
}
EOF

echo "Full backup written to ${OUT} (schema ${SCHEMA_VERSION})."

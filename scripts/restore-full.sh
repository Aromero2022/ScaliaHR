#!/usr/bin/env bash
# Restores a full backup from scripts/backup-full.sh into the LOCAL Supabase
# database, in place and in a single transaction: if any statement fails, or a
# step that writes the SQL fails before the end, nothing changes (D23).
#
# Usage: scripts/restore-full.sh <backup-dir>
#
# Refuses a backup written before manifest version 3 (version 2 lacks the
# bucket's files, version 1 also cross-schema.sql), when its files do not match
# their SHA-256, when the backup's schema version is not the last migration of
# this checkout (check out the matching commit first), or while the web and
# worker containers are running (npm run local:down first).
#
# The bucket's files (D75, PR 7a) are checked and written back before the
# transaction: a key names one file id, whose bytes never change, so writing
# them changes nothing a live row reads. The storage sweep runs in the worker,
# which must be stopped. Before COMMIT the restored stored_files rows not yet
# purged must be exactly the backup's files. The storage endpoint comes from
# STORAGE_S3_* or `supabase status` (local stack only), and @scaliahr/storage
# must be built first (npm run build -w @scaliahr/storage).
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"
# shellcheck source=scripts/lib/local-db-container.sh
source scripts/lib/local-db-container.sh

die() { printf '::error::%s\n' "$*" >&2; exit 1; }

DIR="${1:?Usage: $0 <backup-dir>}"
[ -f "$DIR/manifest.json" ] || die "$DIR has no manifest.json"

manifest_value() {
  node -e 'const m = require(process.argv[1]); const v = process.argv[2].split(".").reduce((o, k) => o?.[k], m); if (typeof v !== "string") process.exit(1); console.log(v);' \
    "$(cd "$DIR" && pwd)/manifest.json" "$1"
}
[ "$(manifest_value format)" = "scaliahr.full-backup" ] || die "$DIR is not a ScaliaHR full backup"
FORMAT_VERSION="$(node -e 'console.log(String(require(process.argv[1]).version ?? 1))' "$(cd "$DIR" && pwd)/manifest.json")"
[ "$FORMAT_VERSION" = "3" ] \
  || die "$DIR is a version-${FORMAT_VERSION} backup and this script restores version 3 only (a version-2 backup has none of the bucket's files, so the restored rows of stored_files could name bytes that are gone; a version-1 backup has no cross-schema.sql either, so its restore would lose the triggers on auth tables). Take a new backup with scripts/backup-full.sh."
for file in app.dump platform.dump cross-schema.sql files.json; do
  expected="$(node -e 'const m = require(process.argv[1]); console.log(m.files[process.argv[2]] ?? "")' "$(cd "$DIR" && pwd)/manifest.json" "$file")"
  [ -f "$DIR/$file" ] && [ "$(sha256_of "$DIR/$file")" = "$expected" ] || die "$DIR/$file is missing or corrupted (SHA-256 mismatch)"
done

BACKUP_VERSION="$(manifest_value schemaVersion)"
CODE_VERSION="$(basename "$(ls supabase/migrations/*.sql | sort | tail -1)" | cut -d_ -f1)"
[ "$BACKUP_VERSION" = "$CODE_VERSION" ] \
  || die "The backup is at schema ${BACKUP_VERSION} but this checkout ends at ${CODE_VERSION}: check out the commit whose last migration is ${BACKUP_VERSION}."

if [ -n "$(docker ps --filter label=com.docker.compose.project=scaliahr --filter status=running -q)" ]; then
  die "The web and worker containers are running: stop them with npm run local:down, then restore."
fi

DB="$(local_db_container)"
local_storage_env

# Schema public is created here, with the owner app.dump names and the ACL initdb gives it (its owner
# UC, PUBLIC USAGE), instead of by app.dump's own CREATE SCHEMA entry, which is left out. pg_dump
# writes public's grants as changes from that ACL, also once DROP SCHEMA has removed public's
# pg_init_privs row, so they only come out right on top of it: the entry alone gives an owner-only
# ACL and leaves PUBLIC without USAGE. The dump's comment and grant changes then apply.
TOC="$(docker exec -i "$DB" pg_restore -l < "$DIR/app.dump")"
PUBLIC_OWNER="$(printf '%s\n' "$TOC" \
  | awk 'NF == 7 && $4 == "SCHEMA" && $5 == "-" && $6 == "public" { n++; owner = $7 } END { if (n == 1) print owner }')"
[[ "$PUBLIC_OWNER" =~ ^[a-z_][a-z0-9_]*$ ]] || die "app.dump does not hold exactly one entry for schema public"
LIST="$(docker exec "$DB" mktemp)"
# Cleanup never changes the exit status: a failure here must not make a committed restore look failed.
trap 'docker exec "$DB" rm -f "$LIST" >/dev/null 2>&1 || echo "::warning::could not remove ${LIST} from ${DB}" >&2' EXIT
printf '%s\n' "$TOC" \
  | awk '!(NF == 7 && $4 == "SCHEMA" && $5 == "-" && $6 == "public")' \
  | docker exec -i "$DB" sh -c 'cat > "$1"' sh "$LIST"

# Every file is checked against files.json before the first one is written.
node scripts/storage-snapshot.mjs restore "$DIR"

echo "Restoring ${DIR} (schema ${BACKUP_VERSION}) into ${DB}..."
# COMMIT goes last and only once every step above it has run: errexit stops this group at the first
# failing step, psql reaches the end of its input inside the transaction and the server rolls it back.
# psql --single-transaction would commit whatever arrived before the failure.
{
  echo "BEGIN;"
  echo "SET lock_timeout = '30s';"
  echo "DROP SCHEMA IF EXISTS public, pgboss, ops CASCADE;"
  # Cascades to sessions, tokens and the rest of auth; public is already gone.
  echo "TRUNCATE auth.users CASCADE;"
  echo "TRUNCATE supabase_migrations.schema_migrations;"
  # Accounts first: public's foreign keys to auth.users are recreated with app.dump.
  docker exec -i "$DB" pg_restore --data-only --disable-triggers -f - < "$DIR/platform.dump"
  echo "CREATE SCHEMA public AUTHORIZATION \"${PUBLIC_OWNER}\";"
  echo "GRANT USAGE ON SCHEMA public TO PUBLIC;"
  docker exec -i "$DB" pg_restore -L "$LIST" -f - < "$DIR/app.dump"
  # Triggers of auth tables that call functions of the three schemas: DROP SCHEMA took them.
  cat "$DIR/cross-schema.sql"
  node scripts/storage-snapshot.mjs check-sql "$DIR"
  echo "NOTIFY pgrst, 'reload schema';"
  echo "COMMIT;"
} | docker exec -i "$DB" psql -U supabase_admin -d postgres -X -q -v ON_ERROR_STOP=1

echo "Full restore complete. Start the stack again with npm run local:up."

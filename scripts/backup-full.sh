#!/usr/bin/env bash
# Full logical backup of the LOCAL Supabase database (D23). Writes a directory
# <backup-root>/full-<UTC time>/ with:
#   app.dump       schemas public, pgboss and ops: structure, data and grants
#   platform.dump  data of the accounts (auth.users, identities, MFA factors,
#                  recovery codes, passkeys) and of the migration history
#   cross-schema.sql  triggers of other schemas' tables that call a function of
#                  public, pgboss or ops
#   manifest.json  schema version, time and SHA-256 of the three files
# Sessions and one-time tokens are left out: after a restore everybody signs in
# again. pg_dump runs inside the database container, so its version always
# matches the server.
#
# Usage: scripts/backup-full.sh [backup-root]   (default: .backups, git-ignored)
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"
# shellcheck source=scripts/lib/local-db-container.sh
source scripts/lib/local-db-container.sh

ROOT="${1:-.backups}"
DB="$(local_db_container)"
STAMP="$(date -u +%Y-%m-%dT%H-%M-%SZ)"
OUT="${ROOT}/full-${STAMP}"

umask 077
mkdir -p "$OUT"

docker exec "$DB" pg_dump -U supabase_admin -d postgres -Fc \
  -n public -n pgboss -n ops > "$OUT/app.dump"
docker exec "$DB" pg_dump -U supabase_admin -d postgres -Fc --data-only \
  -t auth.users -t auth.identities -t auth.mfa_factors -t auth.mfa_recovery_code_sets \
  -t auth.webauthn_credentials -t supabase_migrations.schema_migrations > "$OUT/platform.dump"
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
  "version": 2,
  "schemaVersion": "${SCHEMA_VERSION}",
  "createdAt": "$(date -u +%Y-%m-%dT%H:%M:%SZ)",
  "files": {
    "app.dump": "$(sha256_of "$OUT/app.dump")",
    "platform.dump": "$(sha256_of "$OUT/platform.dump")",
    "cross-schema.sql": "$(sha256_of "$OUT/cross-schema.sql")"
  }
}
EOF

echo "Full backup written to ${OUT} (schema ${SCHEMA_VERSION})."

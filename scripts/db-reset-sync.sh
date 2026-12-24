#!/usr/bin/env bash
set -euo pipefail

# db-reset-sync.sh — Full reset-mode database sync
#
# Usage: scripts/db-reset-sync.sh <DB_URL> <TARGET>
#   TARGET: local, dev or staging. Production is refused (D7, D22), and so is
#   any database carrying the production marker, before anything is touched.

DB_URL="${1:?Usage: $0 <DB_URL> <TARGET>}"
TARGET="${2:?Usage: $0 <DB_URL> <TARGET>}"

# shellcheck source=scripts/lib/db-sync-guard.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib/db-sync-guard.sh"
require_db_sync_mode_allowed reset "$TARGET"
require_not_production_db "$DB_URL"
# Before Step 1: once the history and the schema are gone, Step 3 must not be
# the one that stops.
require_unattended_db_push

RESET_PUBLIC_SQL=$(cat <<'EOSQL'
-- pgboss (D17), ops (D22), rbp_refresh (D63) and ec_field_guard (D73) are
-- created entirely by migrations, so a reset recreates them too.
DROP SCHEMA IF EXISTS pgboss CASCADE;
DROP SCHEMA IF EXISTS ops CASCADE;
DROP SCHEMA IF EXISTS rbp_refresh CASCADE;
DROP SCHEMA IF EXISTS ec_field_guard CASCADE;
DROP SCHEMA public CASCADE;
-- The schema as Supabase's Postgres image creates it (PostgreSQL 15 and later):
-- owned by pg_database_owner, USAGE for PUBLIC, its standard comment. The
-- database owner (postgres) creates objects through that role. Step 5's
-- `supabase db diff` compares the schema's owner, privileges and comment with
-- the migrations applied to a fresh database, so any difference here stops
-- the sync.
CREATE SCHEMA public AUTHORIZATION pg_database_owner;
COMMENT ON SCHEMA public IS 'standard public schema';
-- Schema-level privileges (matches Supabase defaults)
GRANT USAGE ON SCHEMA public TO PUBLIC;
GRANT USAGE ON SCHEMA public TO postgres, anon, authenticated, service_role;
-- Existing objects: ALL to every API role
GRANT ALL ON ALL TABLES    IN SCHEMA public TO postgres, anon, authenticated, service_role;
GRANT ALL ON ALL FUNCTIONS IN SCHEMA public TO postgres, anon, authenticated, service_role;
GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO postgres, anon, authenticated, service_role;
-- Future objects: ALL to every API role
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  GRANT ALL ON TABLES    TO postgres, anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  GRANT ALL ON FUNCTIONS TO postgres, anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  GRANT ALL ON SEQUENCES TO postgres, anon, authenticated, service_role;
-- D77 revokes PUBLIC's EXECUTE on the functions postgres creates, in every
-- schema. That default belongs to no schema, so the DROPs above leave it in
-- place, and the migrations before D77 would create their functions without
-- the EXECUTE for PUBLIC they have on a database created from scratch. This
-- puts PostgreSQL's built-in default back; D77 revokes it again in Step 3.
ALTER DEFAULT PRIVILEGES FOR ROLE postgres GRANT EXECUTE ON FUNCTIONS TO PUBLIC;
EOSQL
)

echo "=== Step 1: Truncate migration history ==="
psql "$DB_URL" -c "TRUNCATE supabase_migrations.schema_migrations;"
REMAINING=$(psql "$DB_URL" -t -A -c "SELECT count(*) FROM supabase_migrations.schema_migrations;")
if [ "$REMAINING" -ne 0 ]; then
  echo "::error::Migration history not empty after truncate ($REMAINING rows remain)"
  exit 1
fi
echo "Verified: schema_migrations is empty."

echo ""
echo "=== Step 2: Reset public schema ==="
# One transaction that stops at the first error: a failed statement leaves the
# database as it was, never half reset.
psql "$DB_URL" -X -v ON_ERROR_STOP=1 -1 <<< "$RESET_PUBLIC_SQL"
echo "Public schema reset with grants applied."

echo ""
echo "=== Step 3: Push all migrations ==="
supabase db push --yes --db-url "$DB_URL" --include-all

echo ""
echo "=== Step 4: Verify migration count ==="
EXPECTED=$(ls supabase/migrations/*.sql | wc -l)
APPLIED=$(psql "$DB_URL" -t -A -c "SELECT count(*) FROM supabase_migrations.schema_migrations;")
echo "Applied: $APPLIED / Expected: $EXPECTED"
if [ "$APPLIED" -ne "$EXPECTED" ]; then
  echo "::error::Expected $EXPECTED migrations, got $APPLIED"
  exit 1
fi

echo ""
echo "=== Step 5: Verify schema diff ==="
bash "$(dirname "${BASH_SOURCE[0]}")/check-schema-drift.sh" --db-url "$DB_URL"

echo ""
echo "=== Step 6: Verify critical objects ==="
psql "$DB_URL" -t -A -F'|' <<'SQL'
SELECT 'custom_access_token_hook' AS object,
       EXISTS(SELECT 1 FROM pg_proc p JOIN pg_namespace n ON p.pronamespace=n.oid
              WHERE n.nspname='public' AND p.proname='custom_access_token_hook') AS present,
       EXISTS(SELECT 1 FROM information_schema.routine_privileges
              WHERE routine_name='custom_access_token_hook'
                AND grantee='supabase_auth_admin'
                AND privilege_type='EXECUTE') AS granted
UNION ALL
SELECT 'requesting_tenant_id',
       EXISTS(SELECT 1 FROM pg_proc p JOIN pg_namespace n ON p.pronamespace=n.oid
              WHERE n.nspname='public' AND p.proname='requesting_tenant_id'), NULL
UNION ALL
SELECT 'is_tenant_admin',
       EXISTS(SELECT 1 FROM pg_proc p JOIN pg_namespace n ON p.pronamespace=n.oid
              WHERE n.nspname='public' AND p.proname='is_tenant_admin'), NULL
UNION ALL
SELECT 'insert_effective_record',
       EXISTS(SELECT 1 FROM pg_proc p JOIN pg_namespace n ON p.pronamespace=n.oid
              WHERE n.nspname='public' AND p.proname='insert_effective_record'), NULL
UNION ALL
SELECT 'effective_record_at',
       EXISTS(SELECT 1 FROM pg_proc p JOIN pg_namespace n ON p.pronamespace=n.oid
              WHERE n.nspname='public' AND p.proname='effective_record_at'), NULL
UNION ALL
SELECT 'anonymize_user',
       EXISTS(SELECT 1 FROM pg_proc p JOIN pg_namespace n ON p.pronamespace=n.oid
              WHERE n.nspname='public' AND p.proname='anonymize_user'), NULL
UNION ALL
SELECT 'export_user_data',
       EXISTS(SELECT 1 FROM pg_proc p JOIN pg_namespace n ON p.pronamespace=n.oid
              WHERE n.nspname='public' AND p.proname='export_user_data'), NULL
UNION ALL
SELECT 'rate_limit_consume',
       EXISTS(SELECT 1 FROM pg_proc p JOIN pg_namespace n ON p.pronamespace=n.oid
              WHERE n.nspname='public' AND p.proname='rate_limit_consume'), NULL
UNION ALL
SELECT 'write_audit_log',
       EXISTS(SELECT 1 FROM pg_proc p JOIN pg_namespace n ON p.pronamespace=n.oid
              WHERE n.nspname='public' AND p.proname='write_audit_log'), NULL
UNION ALL
SELECT 'get_direct_reports',
       EXISTS(SELECT 1 FROM pg_proc p JOIN pg_namespace n ON p.pronamespace=n.oid
              WHERE n.nspname='public' AND p.proname='get_direct_reports'), NULL
UNION ALL
SELECT 'set_manager_assessment',
       EXISTS(SELECT 1 FROM pg_proc p JOIN pg_namespace n ON p.pronamespace=n.oid
              WHERE n.nspname='public' AND p.proname='set_manager_assessment'), NULL
UNION ALL
SELECT 'upsert_self_assessment',
       EXISTS(SELECT 1 FROM pg_proc p JOIN pg_namespace n ON p.pronamespace=n.oid
              WHERE n.nspname='public' AND p.proname='upsert_self_assessment'), NULL
UNION ALL
SELECT 'current_app_user_id',
       EXISTS(SELECT 1 FROM pg_proc p JOIN pg_namespace n ON p.pronamespace=n.oid
              WHERE n.nspname='public' AND p.proname='current_app_user_id'), NULL
UNION ALL
SELECT 'has_app_role',
       EXISTS(SELECT 1 FROM pg_proc p JOIN pg_namespace n ON p.pronamespace=n.oid
              WHERE n.nspname='public' AND p.proname='has_app_role'), NULL
UNION ALL
SELECT 'compute_arco_due_date',
       EXISTS(SELECT 1 FROM pg_proc p JOIN pg_namespace n ON p.pronamespace=n.oid
              WHERE n.nspname='public' AND p.proname='compute_arco_due_date'), NULL
UNION ALL
SELECT 'btree_gist_extension',
       EXISTS(SELECT 1 FROM pg_extension WHERE extname='btree_gist'), NULL;
SQL

echo ""
echo "=== SECURITY DEFINER functions ==="
psql "$DB_URL" -t -A <<'SQL'
SELECT p.proname || ' — SECURITY DEFINER: ' || p.prosecdef
FROM pg_proc p
JOIN pg_namespace n ON p.pronamespace = n.oid
WHERE n.nspname = 'public'
  AND p.proname IN (
    'custom_access_token_hook','is_tenant_admin',
    'insert_effective_record','effective_record_at',
    'anonymize_user','export_user_data',
    'rate_limit_consume','purge_expired_rate_limits',
    'write_audit_log','set_manager_assessment',
    'upsert_self_assessment','get_direct_reports'
  )
ORDER BY p.proname;
SQL

MISSING=$(psql "$DB_URL" -t -A <<'SQL'
SELECT string_agg(fn, ', ')
FROM unnest(ARRAY[
  'custom_access_token_hook','requesting_tenant_id','is_tenant_admin',
  'insert_effective_record','effective_record_at','anonymize_user',
  'export_user_data','rate_limit_consume','write_audit_log',
  'get_direct_reports','set_manager_assessment','upsert_self_assessment',
  'current_app_user_id','has_app_role','compute_arco_due_date'
]) AS fn
WHERE NOT EXISTS (
  SELECT 1 FROM pg_proc p JOIN pg_namespace n ON p.pronamespace=n.oid
  WHERE n.nspname='public' AND p.proname=fn
);
SQL
)
if [ -n "$MISSING" ] && [ "$MISSING" != "" ]; then
  echo "::error::Missing functions: $MISSING"
  exit 1
fi

echo ""
echo "Reset sync complete — all $EXPECTED migrations applied, no drift, all critical objects present."

#!/usr/bin/env bash
# D8, D22: puts a local database in the state dev was in when its schema diff
# failed, requires that diff to fail the same way, applies the pending
# migrations as the dev sync does, and requires "No schema drift." with the
# three exclusion constraints unchanged and enforced. On the way it makes the
# sync fail once, to see that a failed migration leaves the database as it was.
#
# It DESTROYS the database it is given: local hosts only.
#
# Usage: scripts/test-drift-from-dev-state.sh <DB_URL>
set -euo pipefail

DB_URL="${1:-}"

# The whole URL is matched: no second "@", no host list and no query string,
# which libpq would let override the host.
LOCAL_URL='^postgres(ql)?://[^/@?#]*@(127\.0\.0\.1|localhost)(:[0-9]+)?/[A-Za-z0-9_-]+$'
if ! [[ "$DB_URL" =~ $LOCAL_URL ]]; then
  # The URL is not echoed: it may hold a password.
  echo "::error::refusing to run: this script destroys its database and takes only a local URL (127.0.0.1 or localhost)"
  exit 1
fi
# These redirect a libpq connection away from the host in the URL.
unset PGHOSTADDR PGSERVICE PGSERVICEFILE SUPABASE_WORKDIR

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# A tunnel on 127.0.0.1 passes the check above: a database marked as production
# is refused all the same, as the reset script does.
# shellcheck source=scripts/lib/db-sync-guard.sh
source "$REPO_ROOT/scripts/lib/db-sync-guard.sh"
require_not_production_db "$DB_URL"

FIXTURE="$REPO_ROOT/scripts/fixtures/dev-state-before-2026-12-13.sql"
# The last migration dev had applied when its schema diff failed.
BASELINE=20270108000100
WORK="$(mktemp -d)"
on_exit() {
  local status=$?
  rm -rf "$WORK"
  if [ "$status" -ne 0 ]; then
    echo "The database may be left in dev's state, without one of its constraints: supabase db reset rebuilds it." >&2
  fi
}
trap on_exit EXIT
cd "$REPO_ROOT"

query() { psql "$DB_URL" -X -q -t -A -F'|' -v ON_ERROR_STOP=1 -c "$1"; }

echo "=== Step 1: dev's state (old reset, then migrations up to $BASELINE) ==="
# Dev had PostgreSQL's built-in default then: EXECUTE for PUBLIC on every new
# function. D77 revokes it for postgres in every schema, and the fixture's DROP
# SCHEMA does not undo that on a database that already has D77. Not in the
# fixture: the reset dev ran had no such statement.
query "ALTER DEFAULT PRIVILEGES FOR ROLE postgres GRANT EXECUTE ON FUNCTIONS TO PUBLIC"
psql "$DB_URL" -X -q -v ON_ERROR_STOP=1 -1 -f "$FIXTURE"

mkdir -p "$WORK/supabase"
cp "$REPO_ROOT/supabase/config.toml" "$WORK/supabase/config.toml"
cp -r "$REPO_ROOT/supabase/migrations" "$WORK/supabase/migrations"
for file in "$WORK"/supabase/migrations/*.sql; do
  version="$(basename "$file")"
  version="${version%%_*}"
  if [ "$version" -gt "$BASELINE" ]; then rm "$file"; fi
done
SUPABASE_WORKDIR="$WORK" supabase db push --yes --db-url "$DB_URL" --include-all

echo ""
echo "=== Step 2: the catalog shows dev's state ==="
STATE="$(query "
  SELECT n.nspowner = 'postgres'::regrole,
         obj_description(n.oid, 'pg_namespace') IS NULL,
         NOT EXISTS (SELECT 1 FROM aclexplode(n.nspacl) a WHERE a.grantee = 0 AND a.privilege_type = 'USAGE'),
         EXISTS (SELECT 1 FROM aclexplode(n.nspacl) a
                 WHERE a.grantee = 'service_role'::regrole AND a.privilege_type = 'CREATE'),
         f.total, f.without_acl
  FROM pg_namespace n,
       (SELECT count(*) AS total, count(*) FILTER (WHERE p.proacl IS NULL) AS without_acl
        FROM pg_depend d
        JOIN pg_extension e ON e.oid = d.refobjid AND e.extname = 'btree_gist'
        JOIN pg_proc p ON p.oid = d.objid
        WHERE d.classid = 'pg_proc'::regclass AND d.refclassid = 'pg_extension'::regclass AND d.deptype = 'e') f
  WHERE n.nspname = 'public'")"
if [ "$STATE" != "t|t|t|t|188|188" ]; then
  echo "::error::could not build dev's state: owner postgres, no comment, no PUBLIC USAGE, service_role CREATE, functions, functions without ACL = $STATE"
  exit 1
fi
echo "public and btree_gist are as in dev."

echo ""
echo "=== Step 3: the schema diff sees dev's state ==="
# Against the migrations dev had, as in the run that failed: if the diff stopped
# reporting a schema's owner or a function's privileges, step 6 would prove nothing.
if SUPABASE_WORKDIR="$WORK" bash "$REPO_ROOT/scripts/check-schema-drift.sh" --db-url "$DB_URL" >"$WORK/drift-before.log" 2>&1; then
  cat "$WORK/drift-before.log"
  echo "::error::the schema diff reports nothing for a database in dev's state"
  exit 1
fi
for statement in \
  'REVOKE ALL ON SCHEMA "public" FROM PUBLIC;' \
  'REVOKE ALL ON FUNCTION "extensions"."int4_dist"(integer, integer) FROM "anon";'; do
  if ! grep -qxF "$statement" "$WORK/drift-before.log"; then
    tail -n 40 "$WORK/drift-before.log"
    echo "::error::the schema diff of dev's state lacks: $statement"
    exit 1
  fi
done
echo "The diff fails with $(grep '^REVOKE ALL ON FUNCTION' "$WORK/drift-before.log" | sort -u | wc -l) function statements and those of schema public."

# The three that use btree_gist: a later migration may add others.
CONSTRAINTS="SELECT conrelid::regclass, conname, pg_get_constraintdef(oid), condeferrable, condeferred
             FROM pg_constraint
             WHERE contype = 'x'
               AND conname IN ('ec_compensation_user_id_daterange_excl', 'ec_job_information_user_id_daterange_excl',
                               'ec_personal_information_user_id_daterange_excl')
             ORDER BY 1, 2"
# What a failed sync must leave untouched: public, the extension, the
# constraints that are left (by oid: dropped and added back would differ) and
# the history.
UNTOUCHED="SELECT (SELECT nspowner::regrole::text || ' ' || coalesce(nspacl::text, 'NULL') FROM pg_namespace WHERE nspname = 'public'),
                  (SELECT oid FROM pg_extension WHERE extname = 'btree_gist'),
                  (SELECT string_agg(conname || '=' || oid, ',' ORDER BY conname) FROM pg_constraint WHERE contype = 'x'),
                  (SELECT count(*) FROM supabase_migrations.schema_migrations)"

echo ""
echo "=== Step 4: save the exclusion constraints ==="
query "$CONSTRAINTS" >"$WORK/constraints.before"
cat "$WORK/constraints.before"
if [ "$(wc -l <"$WORK/constraints.before")" -ne 3 ]; then
  echo "::error::could not build dev's state: expected 3 exclusion constraints"
  exit 1
fi

echo ""
echo "=== Step 5: a sync that fails midway changes nothing ==="
# Without one of the three constraints the migration raises after it has dropped
# the other two. No transaction of this script surrounds the sync, so each
# comparison has its own reason: the two constraints are back (same oids)
# because the DO block is one statement; public is still dev's and the history
# has no new row because the CLI applies the whole file in one transaction.
EXCLUDE_DEFINITION="$(query "SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conname = 'ec_compensation_user_id_daterange_excl'")"
query "ALTER TABLE public.ec_compensation DROP CONSTRAINT ec_compensation_user_id_daterange_excl"
query "$UNTOUCHED" >"$WORK/untouched.before"
if bash "$REPO_ROOT/scripts/db-migrate-sync.sh" "$DB_URL" local >"$WORK/failed-sync.log" 2>&1; then
  cat "$WORK/failed-sync.log"
  echo "::error::the sync succeeded without one of the three exclusion constraints"
  exit 1
fi
if ! grep -q "2 of the three expected exclusion constraints exist" "$WORK/failed-sync.log"; then
  tail -n 40 "$WORK/failed-sync.log"
  echo "::error::the sync failed for another reason than the missing constraint"
  exit 1
fi
query "$UNTOUCHED" >"$WORK/untouched.after"
if ! diff "$WORK/untouched.before" "$WORK/untouched.after"; then
  echo "::error::a failed migration changed the database or was recorded"
  exit 1
fi
query "ALTER TABLE public.ec_compensation ADD CONSTRAINT ec_compensation_user_id_daterange_excl $EXCLUDE_DEFINITION"
echo "The sync failed, and public, btree_gist, the other two constraints and the history are as they were."

echo ""
echo "=== Step 6: apply the pending migrations as the dev sync does ==="
bash "$REPO_ROOT/scripts/db-migrate-sync.sh" "$DB_URL" local

echo ""
echo "=== Step 7: schema diff ==="
if ! bash "$REPO_ROOT/scripts/check-schema-drift.sh" --db-url "$DB_URL" | tee "$WORK/drift.log"; then
  echo "::error::a database in dev's state still drifts after the pending migrations"
  exit 1
fi
if ! grep -qx "No schema drift." "$WORK/drift.log"; then
  echo "::error::the schema diff did not report 'No schema drift.'"
  exit 1
fi
# From the catalog too: the diff does not report every privilege (D8).
STATE="$(query "
  SELECT n.nspowner::regrole, obj_description(n.oid, 'pg_namespace'),
         (SELECT string_agg(DISTINCT p.proowner::regrole || ' ' || coalesce(p.proacl::text, 'NULL'), ' | ')
          FROM pg_depend d
          JOIN pg_extension e ON e.oid = d.refobjid AND e.extname = 'btree_gist'
          JOIN pg_proc p ON p.oid = d.objid
          WHERE d.classid = 'pg_proc'::regclass AND d.refclassid = 'pg_extension'::regclass AND d.deptype = 'e')
  FROM pg_namespace n WHERE n.nspname = 'public'")"
EXPECTED='pg_database_owner|standard public schema|supabase_admin {=X/supabase_admin,supabase_admin=X/supabase_admin,postgres=X*/supabase_admin}'
if [ "$STATE" != "$EXPECTED" ]; then
  echo "::error::public or btree_gist are not as on a database created from scratch: $STATE"
  exit 1
fi
echo "public and btree_gist are as on a database created from scratch."

echo ""
echo "=== Step 8: the exclusion constraints are unchanged and reject overlaps ==="
query "$CONSTRAINTS" >"$WORK/constraints.after"
if ! diff "$WORK/constraints.before" "$WORK/constraints.after"; then
  echo "::error::the exclusion constraints changed"
  exit 1
fi

# Rolled back. The second row must fail with 23P01 on the table's constraint:
# an accepted row raises P0001 and any other error is not caught.
overlap_is_rejected() {
  local table="$1" columns="$2" values="$3"
  local tenant='d8000000-0000-4000-8000-000000000001' user='d8000000-0000-4000-8000-000000000002'
  local insert="INSERT INTO public.$table (tenant_id, user_id, start_date, $columns)"
  psql "$DB_URL" -X -q -v ON_ERROR_STOP=1 <<SQL
BEGIN;
INSERT INTO public.tenants (id, name, slug) VALUES ('$tenant', 'D8 drift probe', 'd8-drift-probe');
INSERT INTO public.users (id, tenant_id, email, first_name, last_name)
VALUES ('$user', '$tenant', 'probe@d8-drift-probe.test', 'D8', 'Probe');
$insert VALUES ('$tenant', '$user', '2020-01-01', $values);
DO \$probe\$
DECLARE
  violated text;
BEGIN
  $insert VALUES ('$tenant', '$user', '2021-01-01', $values);
  RAISE EXCEPTION 'overlap accepted on $table';
EXCEPTION WHEN exclusion_violation THEN
  GET STACKED DIAGNOSTICS violated = CONSTRAINT_NAME;
  IF violated <> '${table}_user_id_daterange_excl' THEN
    RAISE EXCEPTION 'overlap on $table rejected by %', violated;
  END IF;
END
\$probe\$;
ROLLBACK;
SQL
  echo "$table: overlap rejected (23P01)."
}

overlap_is_rejected ec_job_information "job_title" "'Probe'"
overlap_is_rejected ec_compensation "base_salary" "1"
overlap_is_rejected ec_personal_information "first_name, last_name" "'D8', 'Probe'"

echo ""
echo "A database in dev's state ends in no schema drift, with its constraints intact."

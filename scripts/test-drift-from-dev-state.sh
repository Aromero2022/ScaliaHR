#!/usr/bin/env bash
# D8, D22: puts a local database in the state dev was in when its schema diff
# failed, applies the pending migrations as the dev sync does, and requires
# "No schema drift." with every exclusion constraint unchanged and enforced.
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
FIXTURE="$REPO_ROOT/scripts/fixtures/dev-state-before-2026-12-13.sql"
# The last migration dev had applied when its schema diff failed.
BASELINE=20270108000100
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
cd "$REPO_ROOT"

query() { psql "$DB_URL" -X -q -t -A -F'|' -v ON_ERROR_STOP=1 -c "$1"; }

echo "=== Step 1: dev's state (old reset, then migrations up to $BASELINE) ==="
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

CONSTRAINTS="SELECT conrelid::regclass, conname, pg_get_constraintdef(oid), condeferrable, condeferred
             FROM pg_constraint WHERE contype = 'x' ORDER BY 1, 2"

echo ""
echo "=== Step 3: save the exclusion constraints ==="
query "$CONSTRAINTS" >"$WORK/constraints.before"
cat "$WORK/constraints.before"
if [ "$(wc -l <"$WORK/constraints.before")" -ne 3 ]; then
  echo "::error::could not build dev's state: expected 3 exclusion constraints"
  exit 1
fi

echo ""
echo "=== Step 4: apply the pending migrations as the dev sync does ==="
bash "$REPO_ROOT/scripts/db-migrate-sync.sh" "$DB_URL" local

echo ""
echo "=== Step 5: schema diff ==="
if ! bash "$REPO_ROOT/scripts/check-schema-drift.sh" --db-url "$DB_URL" | tee "$WORK/drift.log"; then
  echo "::error::a database in dev's state still drifts after the pending migrations"
  exit 1
fi
if ! grep -qx "No schema drift." "$WORK/drift.log"; then
  echo "::error::the schema diff did not report 'No schema drift.'"
  exit 1
fi

echo ""
echo "=== Step 6: the exclusion constraints are unchanged and reject overlaps ==="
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

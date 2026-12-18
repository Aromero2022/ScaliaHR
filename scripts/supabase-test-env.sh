#!/usr/bin/env bash
# Exports the variables the integration tests read, taken from the local
# Supabase stack. Must be sourced: `source scripts/supabase-test-env.sh`.
#
# SUPABASE_TEST_DB_URL is deliberately not SUPABASE_DB_URL: db-remote-sync.yml
# holds the remote connection string in SUPABASE_DB_URL.

_status="$(supabase status --output env)" || {
  echo "::error::supabase status failed — is the local stack running?"
  return 1
}

_status_value() {
  printf '%s\n' "$_status" \
    | sed -n "s/^$1=//p" \
    | head -1 \
    | sed -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'$/\1/"
}

export SUPABASE_URL="$(_status_value API_URL)"
export SUPABASE_ANON_KEY="$(_status_value ANON_KEY)"
export SUPABASE_SERVICE_ROLE_KEY="$(_status_value SERVICE_ROLE_KEY)"
export SUPABASE_JWT_SECRET="$(_status_value JWT_SECRET)"
export SUPABASE_TEST_DB_URL="$(_status_value DB_URL)"
export MAILPIT_URL="$(_status_value MAILPIT_URL)"
# [local_smtp] smtp_port in supabase/config.toml (D20).
export MAILPIT_SMTP_PORT=54325
# D75 (PR 7a): Storage's S3 endpoint and keys (storage-api must be running).
export STORAGE_S3_URL="$(_status_value STORAGE_S3_URL)"
export STORAGE_S3_REGION="$(_status_value S3_PROTOCOL_REGION)"
export STORAGE_S3_ACCESS_KEY_ID="$(_status_value S3_PROTOCOL_ACCESS_KEY_ID)"
export STORAGE_S3_SECRET_ACCESS_KEY="$(_status_value S3_PROTOCOL_ACCESS_KEY_SECRET)"

# Create a non-BYPASSRLS role for Prisma integration tests so RLS is enforced.
_db_url="$SUPABASE_TEST_DB_URL"
if [ -n "$_db_url" ]; then
  psql "$_db_url" -v ON_ERROR_STOP=1 -q <<'ROLE_SQL'
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'prisma_test') THEN
    CREATE ROLE prisma_test LOGIN PASSWORD 'prisma_test_pw'
           NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
    GRANT authenticated TO prisma_test;
    GRANT USAGE ON SCHEMA public TO prisma_test;
    GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO prisma_test;
    GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO prisma_test;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public
      GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO prisma_test;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public
      GRANT USAGE, SELECT ON SEQUENCES TO prisma_test;
  END IF;
END $$;
ROLE_SQL
  export PRISMA_TEST_DB_URL="${_db_url/postgres:postgres/prisma_test:prisma_test_pw}"

  # worker_app is created by migration D17 without a password; give it a test one.
  psql "$_db_url" -v ON_ERROR_STOP=1 -q -c "ALTER ROLE worker_app WITH PASSWORD 'worker_test_pw'"
  export WORKER_TEST_DB_URL="${_db_url/postgres:postgres/worker_app:worker_test_pw}"

  # email_enqueuer (migration D20) gets a test password the same way.
  psql "$_db_url" -v ON_ERROR_STOP=1 -q -c "ALTER ROLE email_enqueuer WITH PASSWORD 'enqueuer_test_pw'"
  export EMAIL_ENQUEUER_TEST_DB_URL="${_db_url/postgres:postgres/email_enqueuer:enqueuer_test_pw}"

  # prisma_app is the role the web server calls the rate limiter with (D28).
  psql "$_db_url" -v ON_ERROR_STOP=1 -q -c "ALTER ROLE prisma_app WITH PASSWORD 'prisma_app_test_pw'"
  export PRISMA_APP_TEST_DB_URL="${_db_url/postgres:postgres/prisma_app:prisma_app_test_pw}"
fi
unset _db_url

_missing=""
for _var in SUPABASE_URL SUPABASE_ANON_KEY SUPABASE_SERVICE_ROLE_KEY SUPABASE_JWT_SECRET SUPABASE_TEST_DB_URL MAILPIT_URL \
  STORAGE_S3_URL STORAGE_S3_REGION STORAGE_S3_ACCESS_KEY_ID STORAGE_S3_SECRET_ACCESS_KEY; do
  if [ -z "${!_var}" ]; then
    _missing="$_missing $_var"
  fi
done
unset -f _status_value
unset _status _var

if [ -n "$_missing" ]; then
  echo "::error::Empty after reading 'supabase status --output env':$_missing (auth, API and storage must be running)"
  unset _missing
  return 1
fi
unset _missing

echo "Exported SUPABASE_URL=$SUPABASE_URL, SUPABASE_TEST_DB_URL host=$(printf '%s' "$SUPABASE_TEST_DB_URL" | sed -E 's#^[a-z]+://[^@]*@([^/]+)/.*#\1#'), and the anon/service/JWT keys."

-- D22 (note of 2026-12-22): read-only role for the schema drift detector.
--
-- .github/workflows/db-drift-check.yml compares supabase/migrations on main
-- with the migration history of the hosted dev database. It connects as this
-- role, which can read supabase_migrations.schema_migrations and nothing else
-- it is granted here. The role is created by a migration, like prisma_app and
-- worker_app, so that it also exists in the database `supabase db diff` builds
-- from the migrations: a role created by hand on the hosted database would be
-- reported as drift by the sync's own check.
--
-- The role is NOLOGIN and has no password here. LOGIN and a password are set
-- by hand on each hosted database (docs/RUNBOOK.md, section 14), never in SQL
-- kept in the repository; supabase/drift-allowlist.txt tolerates that one
-- difference.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'db_drift_reader') THEN
    CREATE ROLE db_drift_reader NOLOGIN NOINHERIT NOCREATEDB NOCREATEROLE NOBYPASSRLS CONNECTION LIMIT 3;
  END IF;
END $$;

-- The grants below are the barrier: the role can write to no table of the
-- application nor to the history. These two settings are a second layer; a
-- session can turn the read-only default off, and then still only has what
-- PUBLIC has in the database (temporary tables, large objects).
ALTER ROLE db_drift_reader SET default_transaction_read_only = on;
ALTER ROLE db_drift_reader SET statement_timeout = '10s';

GRANT USAGE ON SCHEMA supabase_migrations TO db_drift_reader;
GRANT SELECT ON supabase_migrations.schema_migrations TO db_drift_reader;

-- A GRANT by a role that cannot grant only warns, and the migration would be
-- recorded as applied with a detector that cannot read. Fail here instead.
DO $$
BEGIN
  IF NOT has_schema_privilege('db_drift_reader', 'supabase_migrations', 'USAGE')
     OR NOT has_table_privilege('db_drift_reader', 'supabase_migrations.schema_migrations', 'SELECT') THEN
    RAISE EXCEPTION 'db_drift_reader cannot read supabase_migrations.schema_migrations';
  END IF;
END $$;

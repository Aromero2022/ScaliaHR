-- D77: a new object of public is born without privileges for the Data API
-- roles, and a new function without EXECUTE for PUBLIC.
--
-- Until now the default privileges of postgres in public gave anon and
-- authenticated SELECT on every new table (D66 had taken INSERT and UPDATE,
-- D46 DELETE, D25 the rest), everything on every new sequence and EXECUTE on
-- every new function, and service_role everything. A migration that forgot its
-- REVOKE exposed its object. That is the state of a Supabase project with
-- «Automatically expose new tables» turned on (Data API settings).
--
-- Turned off, that switch runs for postgres in public: REVOKE SELECT, INSERT,
-- UPDATE, DELETE ON TABLES, REVOKE USAGE, SELECT ON SEQUENCES and REVOKE
-- EXECUTE ON FUNCTIONS, FROM anon, authenticated, service_role (the SQL of
-- Supabase CLI 3.6.0 for `auto_expose_new_tables = false`). The three first
-- statements below revoke ALL from the same roles: everything the switch
-- revokes and what it leaves (TRUNCATE, REFERENCES, TRIGGER and MAINTAIN on
-- tables, UPDATE on sequences), so turning the switch off afterwards changes
-- nothing here. PUBLIC is named too: Supabase's defaults give it nothing in
-- public, and a default granted to it there by hand would otherwise survive.
--
-- Only objects created from now on are affected: no existing grant changes,
-- and neither does the column list of users (D47). prisma_app keeps its default
-- SELECT on tables and USAGE on sequences (what D66 left of
-- 20261023030300_app_roles.sql).
--
-- The statements are idempotent and are written for postgres, which is not a
-- superuser: it cannot change the default privileges of supabase_admin, and
-- this file does not try to (docs/ARCHITECTURE.md, D77).

ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  REVOKE ALL ON TABLES FROM PUBLIC, anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  REVOKE ALL ON SEQUENCES FROM PUBLIC, anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  REVOKE ALL ON FUNCTIONS FROM PUBLIC, anon, authenticated, service_role;

-- PostgreSQL gives EXECUTE on every new function to PUBLIC, and anon and
-- authenticated hold it through PUBLIC. That default is global: the REVOKE
-- above, limited to one schema, cannot remove it. So this statement has no
-- IN SCHEMA and reaches every function postgres creates from now on, in any
-- schema (pgboss, rbp_refresh and ec_field_guard too). Each migration grants
-- EXECUTE to the roles that call its function.
ALTER DEFAULT PRIVILEGES FOR ROLE postgres
  REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;

-- D66 (Phase 11, PR 5a): closes the Known Risk «`users` and the Foundation
-- Catalogs Writable by Any Member of the Tenant». Until now any member of a
-- tenant could INSERT and UPDATE `users` and the foundation catalogs through
-- the Data API with their own session: the write policies asked only for the
-- tenant, and `anon`, `authenticated` and `prisma_app` held INSERT and UPDATE
-- through default privileges.
--
-- The rule after this migration, checked by
-- apps/web/__tests__/integration/write-privileges.test.ts:
--   * `anon` holds no INSERT or UPDATE on any table of `public`.
--   * `authenticated` holds INSERT or UPDATE only on a table the app writes
--     through the Data API with the user's session, and every such write has a
--     RESTRICTIVE policy that asks who may write (an RBP permission, or the
--     person's own row), not only the module gate of D64.
--   * The catalogs and notification_preferences, written by Server Actions
--     through Prisma, are written by `prisma_app` alone. Tables no app path
--     writes lose `prisma_app` too (section 5). Elsewhere `prisma_app`
--     keeps the table grants earlier migrations gave it: it is a server-only
--     role that always carries the user's claims, and its writes are still
--     decided by RLS, including the RESTRICTIVE policies TO authenticated
--     (it is a member). The test pins the list of tables it can write.
--   * New tables give no INSERT or UPDATE to anyone by default: each migration
--     names its writers.
--
-- Writers that stay, and why they are not affected:
--   * `users`: `createTenant` writes as the platform (ADMIN_DATABASE_URL), the
--     seed and the scripts as `postgres`, and `anonymize_user()` is SECURITY
--     DEFINER (owner `postgres`). No app path writes it as `authenticated` or
--     `prisma_app`.
--   * The catalogs: no screen writes them yet (PR 5b and 5d add the framework
--     and its Server Actions). `prisma_app` keeps INSERT and UPDATE with a
--     policy that asks the RBP key, so 5b only adds its functions.
--   * `insert_effective_record()`, `upsert_self_assessment()`,
--     `set_manager_assessment()` and `anonymize_user()` are SECURITY DEFINER and
--     check their own permissions; RLS does not reach them.
--
-- No DELETE is granted or allowed anywhere (D46).

-- 1. users: no writer but the platform and SECURITY DEFINER functions.
DROP POLICY IF EXISTS users_tenant_insert ON public.users;
DROP POLICY IF EXISTS users_tenant_update ON public.users;
-- Revoking at table level also revokes every column privilege of the table.
REVOKE INSERT, UPDATE ON public.users FROM anon, authenticated, prisma_app;

-- 2. The foundation catalogs: written only by prisma_app, with the RBP key of
--    their family and an AAL2 session, as picklists ask (D65) (D66, «Split
--    (e)», PR 5a). The tenant-only policies go.
DROP POLICY IF EXISTS departments_tenant_insert ON public.departments;
DROP POLICY IF EXISTS departments_tenant_update ON public.departments;
DROP POLICY IF EXISTS job_families_tenant_insert ON public.job_families;
DROP POLICY IF EXISTS job_families_tenant_update ON public.job_families;
DROP POLICY IF EXISTS job_roles_tenant_insert ON public.job_roles;
DROP POLICY IF EXISTS job_roles_tenant_update ON public.job_roles;
DROP POLICY IF EXISTS job_classifications_tenant_insert ON public.job_classifications;
DROP POLICY IF EXISTS job_classifications_tenant_update ON public.job_classifications;
DROP POLICY IF EXISTS positions_tenant_insert ON public.positions;
DROP POLICY IF EXISTS positions_tenant_update ON public.positions;
DROP POLICY IF EXISTS legal_entities_insert ON public.legal_entities;
DROP POLICY IF EXISTS legal_entities_update ON public.legal_entities;
DROP POLICY IF EXISTS business_units_insert ON public.business_units;
DROP POLICY IF EXISTS business_units_update ON public.business_units;
DROP POLICY IF EXISTS locations_insert ON public.locations;
DROP POLICY IF EXISTS locations_update ON public.locations;

DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT * FROM (VALUES
      ('departments', 'ec.manage_org_structure'),
      ('legal_entities', 'ec.manage_org_structure'),
      ('business_units', 'ec.manage_org_structure'),
      ('locations', 'ec.manage_org_structure'),
      -- The job structures use the organization's key until PR 5d gives
      -- them ec.manage_job_structure (D66, question 6).
      ('job_families', 'ec.manage_org_structure'),
      ('job_roles', 'ec.manage_org_structure'),
      ('job_classifications', 'ec.manage_org_structure'),
      ('positions', 'ec.manage_positions')
    ) AS v(tbl, perm)
  LOOP
    EXECUTE format('REVOKE INSERT, UPDATE ON public.%I FROM anon, authenticated', r.tbl);
    EXECUTE format('GRANT INSERT, UPDATE ON public.%I TO prisma_app', r.tbl);
    EXECUTE format(
      'CREATE POLICY %I ON public.%I FOR INSERT TO prisma_app
         WITH CHECK (tenant_id = (SELECT public.requesting_tenant_id())
           AND (SELECT public.rbp_has_permission(%L, ''edit''))
           AND (SELECT public.requesting_aal2()))',
      r.tbl || '_rbp_insert', r.tbl, r.perm);
    EXECUTE format(
      'CREATE POLICY %I ON public.%I FOR UPDATE TO prisma_app
         USING (tenant_id = (SELECT public.requesting_tenant_id())
           AND (SELECT public.rbp_has_permission(%L, ''edit''))
           AND (SELECT public.requesting_aal2()))
         WITH CHECK (tenant_id = (SELECT public.requesting_tenant_id())
           AND (SELECT public.rbp_has_permission(%L, ''edit''))
           AND (SELECT public.requesting_aal2()))',
      r.tbl || '_rbp_update', r.tbl, r.perm, r.perm);
  END LOOP;
END $$;

-- 3. object_definitions and business_rules: no privileges at all (D66,
--    question 3); PR 5b drops them. No reader and no data the app wrote.
DROP POLICY IF EXISTS object_definitions_tenant_insert ON public.object_definitions;
DROP POLICY IF EXISTS object_definitions_tenant_update ON public.object_definitions;
DROP POLICY IF EXISTS business_rules_tenant_insert ON public.business_rules;
DROP POLICY IF EXISTS business_rules_tenant_update ON public.business_rules;
REVOKE SELECT, INSERT, UPDATE ON public.object_definitions FROM anon, authenticated, prisma_app;
REVOKE SELECT, INSERT, UPDATE ON public.business_rules FROM anon, authenticated, prisma_app;

-- 4. lms_tenant_map and lms_user_map (D66, decision 1): any member could write
--    them while the lms module was on. The app has no caller of their writers
--    (provisionTenantLms, syncLmsUsers), so they are closed until the LMS
--    integration gets a server-side writer with its own key.
DROP POLICY IF EXISTS lms_tenant_map_insert ON public.lms_tenant_map;
DROP POLICY IF EXISTS lms_tenant_map_update ON public.lms_tenant_map;
DROP POLICY IF EXISTS lms_user_map_insert ON public.lms_user_map;
DROP POLICY IF EXISTS lms_user_map_update ON public.lms_user_map;
REVOKE INSERT, UPDATE ON public.lms_tenant_map FROM anon, authenticated, prisma_app;
REVOKE INSERT, UPDATE ON public.lms_user_map FROM anon, authenticated, prisma_app;

-- 5. Tables no app path writes, neither through the Data API nor through
--    Prisma: system_configurations and user_tenant_memberships (createTenant
--    writes them as the platform; no policy ever let authenticated write the
--    memberships), succession_plans and talent_pools (Phase 18a builds their
--    screens and grants their writer with its RBP key). Their policies asked
--    only for the tenant (and D64's module gate), so prisma_app loses them too.
REVOKE INSERT, UPDATE ON public.system_configurations FROM anon, authenticated, prisma_app;
REVOKE INSERT, UPDATE ON public.succession_plans FROM anon, authenticated, prisma_app;
REVOKE INSERT, UPDATE ON public.talent_pools FROM anon, authenticated, prisma_app;
REVOKE INSERT, UPDATE ON public.user_tenant_memberships FROM anon, authenticated, prisma_app;

-- 6. notification_preferences is written by its Server Actions through Prisma
--    (lib/notifications/preferences.ts). D59's column grants move from
--    authenticated to prisma_app as they were (insert the choice, update only
--    `enabled`); its policies, TO authenticated, still apply to prisma_app,
--    which is a member.
REVOKE INSERT, UPDATE ON public.notification_preferences FROM authenticated, prisma_app;
GRANT INSERT (tenant_id, user_id, event_type, channel, enabled), UPDATE (enabled)
  ON public.notification_preferences TO prisma_app;

-- 7. Writes the Data API does make with the user's session: a RESTRICTIVE
--    policy with the RBP permission its Server Action asks, so a direct
--    PostgREST call cannot do more than the action. arco.manage and
--    admin_center.access exist only with the view action in the catalog, and
--    their Server Actions (admin-center/arco/actions.ts,
--    lib/admin-center/favorites.ts) ask exactly that, so view is the write
--    gate there. employee_skills has no UPDATE grant for authenticated today;
--    its UPDATE policy guards a future grant.
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT * FROM (VALUES
      ('tenant_rate_limits', 'admin.manage_config', 'edit', true),
      ('arco_requests', 'arco.manage', 'view', true),
      ('skill_ontology', 'tih.ontology', 'edit', true),
      ('job_role_skills', 'tih.job_requirements', 'edit', true),
      ('employee_skills', 'tih.employee_skills', 'edit', true),
      ('performance_goals', 'pmgm.view_own_goals', 'edit', true),
      ('continuous_feedbacks', 'pmgm.give_feedback', 'edit', true),
      ('admin_tool_favorites', 'admin_center.access', 'view', true),
      ('tenants', 'admin.manage_tenant', 'edit', false)
    ) AS v(tbl, perm, act, has_insert)
  LOOP
    IF r.has_insert THEN
      EXECUTE format(
        'CREATE POLICY %I ON public.%I AS RESTRICTIVE FOR INSERT TO authenticated
           WITH CHECK ((SELECT public.rbp_has_permission(%L, %L::public.rbp_action)))',
        r.tbl || '_rbp_write_insert', r.tbl, r.perm, r.act);
    END IF;
    EXECUTE format(
      'CREATE POLICY %I ON public.%I AS RESTRICTIVE FOR UPDATE TO authenticated
         USING ((SELECT public.rbp_has_permission(%L, %L::public.rbp_action)))
         WITH CHECK ((SELECT public.rbp_has_permission(%L, %L::public.rbp_action)))',
      r.tbl || '_rbp_write_update', r.tbl, r.perm, r.act, r.perm, r.act);
  END LOOP;
END $$;

-- user_settings holds the person's own settings (the active tenant); no RBP
-- key applies, so its RESTRICTIVE policies pin the write to the own row.
CREATE POLICY user_settings_own_write_insert ON public.user_settings
  AS RESTRICTIVE FOR INSERT TO authenticated
  WITH CHECK (user_id = (SELECT auth.uid()));
CREATE POLICY user_settings_own_write_update ON public.user_settings
  AS RESTRICTIVE FOR UPDATE TO authenticated
  USING (user_id = (SELECT auth.uid()))
  WITH CHECK (user_id = (SELECT auth.uid()));

-- 8. anon writes nothing in public.
REVOKE INSERT, UPDATE ON ALL TABLES IN SCHEMA public FROM anon;

-- 9. The default privileges that caused it: Supabase's `arw` for anon and
--    authenticated, and 20261023030300_app_roles.sql's for prisma_app, on the
--    tables `postgres` creates. SELECT stays; INSERT and UPDATE are granted by
--    each table's own migration from now on.
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  REVOKE INSERT, UPDATE ON TABLES FROM anon, authenticated, prisma_app;

-- D68 (Phase 11 PR 6b-3, item 2, decision 6): «Configuración del sistema»
-- is retired. The tool listed the tenant's raw rows of system_configurations,
-- read-only, under admin.manage_config (edit), through the tenant admins' part
-- of system_configurations_select. Its rows now have their screens or no
-- reader:
--   - platform.timezone and platform.locale: «Configuración de la empresa»
--     (6a, admin.manage_company_settings);
--   - the password rules: «Contraseña e inicio de sesión» (6b-3,
--     tenant_login_policies; the rows below were never read);
--   - company.branding: read by email_branding() as its owner; the Theme
--     Manager gives it a screen (PR 7, D68 item 8);
--   - security.password_policy, security.session_timeout_minutes and, in older
--     tenants, modules.active: read by nothing (the platform wrote them in
--     20261022040000, and seed.sql did until this PR; no app role could write
--     them since 20261214000100).
--
-- This file, as the platform:
-- 1. sets deleted_at on every live favorite of the tool, so no live row
--    points to a tool that no longer exists (the CHECK on tool_id checks the
--    shape only and does not change);
-- 2. gives admin.manage_company_settings (view) to every live role that holds
--    admin.manage_config (edit) and neither level of the company settings key,
--    so whoever read the raw list still reads every row of it that stays (6a
--    gave edit to every such role; a role edited since may lack it). View, not
--    edit: the list was read-only;
-- 3. removes the three rows nothing reads;
-- 4. leaves system_configurations_select with the key's part only: the two
--    platform rows and company.branding, with admin.manage_company_settings
--    (view or edit). company.branding is in it so that no role loses a row
--    that stays (D68 item 2): the raw list showed it, and it keeps its owner's
--    reading (email_branding()) and its screen in PR 7. The tenant admins'
--    reading of every key through is_tenant_admin() ends with the tool: the
--    Data API showed them every key, the screen only with admin.manage_config
--    (edit), which step 2 covers. No write policy or privilege changes: only
--    the two platform rows are written (6a).
-- The proof at the end fails the migration if a live favorite, a retired row
-- or the admins' part of the policy is left, if the SELECT policy is missing
-- or does not ask the key for the three rows, or if a role that managed the
-- configuration cannot read them.

-- ─── 1. The favorites ────────────────────────────────────────────────────────

UPDATE public.admin_tool_favorites
SET deleted_at = now(), updated_at = now()
WHERE tool_id = 'system-configuration' AND deleted_at IS NULL;

-- ─── 2. The readers of the rows that stay ───────────────────────────────────

-- backfill:begin
INSERT INTO public.role_permissions (tenant_id, role_id, permission_key, action)
SELECT pr.tenant_id, pr.id, 'admin.manage_company_settings', 'view'::public.rbp_action
FROM public.permission_roles pr
WHERE pr.deleted_at IS NULL
  AND EXISTS (
    SELECT 1 FROM public.role_permissions cfg
    WHERE cfg.role_id = pr.id AND cfg.tenant_id = pr.tenant_id
      AND cfg.permission_key = 'admin.manage_config' AND cfg.action = 'edit' AND cfg.deleted_at IS NULL
  )
  AND NOT EXISTS (
    SELECT 1 FROM public.role_permissions mine
    WHERE mine.role_id = pr.id AND mine.permission_key = 'admin.manage_company_settings'
      AND mine.deleted_at IS NULL
  );
-- backfill:end

-- ─── 3. The rows nothing reads ──────────────────────────────────────────────

DELETE FROM public.system_configurations
WHERE key IN ('security.password_policy', 'security.session_timeout_minutes', 'modules.active');

-- ─── 4. The SELECT policy ───────────────────────────────────────────────────

ALTER POLICY system_configurations_select ON public.system_configurations
  USING (
    tenant_id = (SELECT public.requesting_tenant_id())
    AND key IN ('platform.timezone', 'platform.locale', 'company.branding')
    AND ((SELECT public.rbp_has_permission('admin.manage_company_settings', 'view'))
         OR (SELECT public.rbp_has_permission('admin.manage_company_settings', 'edit')))
  );

-- ─── 5. The proof ────────────────────────────────────────────────────────────

DO $$
DECLARE
  v_favorites integer;
  v_rows text;
  v_policy text;
  v_select text;
  v_missing text;
BEGIN
  SELECT count(*) INTO v_favorites
  FROM public.admin_tool_favorites
  WHERE tool_id = 'system-configuration' AND deleted_at IS NULL;
  IF v_favorites > 0 THEN
    RAISE EXCEPTION 'D68: % live favorites of «Configuración del sistema»', v_favorites;
  END IF;

  SELECT string_agg(DISTINCT key, ', ') INTO v_rows
  FROM public.system_configurations
  WHERE key IN ('security.password_policy', 'security.session_timeout_minutes', 'modules.active');
  IF v_rows IS NOT NULL THEN
    RAISE EXCEPTION 'D68: retired rows of system_configurations left: %', v_rows;
  END IF;

  SELECT string_agg(p.policyname || ' ' || p.cmd || ' ' || coalesce(p.qual, ''), '; ') INTO v_policy
  FROM pg_policies p
  WHERE p.schemaname = 'public' AND p.tablename = 'system_configurations' AND p.cmd = 'SELECT'
    AND (p.policyname <> 'system_configurations_select' OR p.qual LIKE '%is_tenant_admin%');
  IF v_policy IS NOT NULL THEN
    RAISE EXCEPTION 'D68: the tenant admins still read every key of system_configurations: %', v_policy;
  END IF;

  SELECT p.qual INTO v_select
  FROM pg_policies p
  WHERE p.schemaname = 'public' AND p.tablename = 'system_configurations'
    AND p.policyname = 'system_configurations_select' AND p.cmd = 'SELECT';
  IF v_select IS NULL
     OR v_select NOT LIKE '%''platform.timezone''::text, ''platform.locale''::text, ''company.branding''::text%'
     OR v_select NOT LIKE '%rbp_has_permission(''admin.manage_company_settings''::text, ''view''::rbp_action)%'
     OR v_select NOT LIKE '%rbp_has_permission(''admin.manage_company_settings''::text, ''edit''::rbp_action)%' THEN
    RAISE EXCEPTION 'D68: system_configurations_select does not ask admin.manage_company_settings for the rows that stay: %',
      coalesce(v_select, 'no policy');
  END IF;

  SELECT string_agg(pr.tenant_id::text || ' ' || pr.name, '; ') INTO v_missing
  FROM public.permission_roles pr
  WHERE pr.deleted_at IS NULL
    AND EXISTS (
      SELECT 1 FROM public.role_permissions cfg
      WHERE cfg.role_id = pr.id AND cfg.tenant_id = pr.tenant_id
        AND cfg.permission_key = 'admin.manage_config' AND cfg.action = 'edit' AND cfg.deleted_at IS NULL
    )
    AND NOT EXISTS (
      SELECT 1 FROM public.role_permissions mine
      WHERE mine.role_id = pr.id AND mine.permission_key = 'admin.manage_company_settings'
        AND mine.deleted_at IS NULL
    );
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION 'D68: roles that managed the configuration and cannot read the rows that stay: %', v_missing;
  END IF;
END;
$$;

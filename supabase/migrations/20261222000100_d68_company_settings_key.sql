-- D68 (Phase 11 PR 6a, item 1, decision 2): the key
-- admin.manage_company_settings («Configuración de la empresa»: the tenant's
-- time zone and language), levels view and edit, category admin, module
-- platform, requires_admin_center and not sensitive. View reads the screen;
-- edit saves it (the policies of 20261222000200 ask edit and AAL2 for the
-- UPDATE of the two rows). The key counts in RBP safeguard 4
-- (requires_admin_center).
--
-- D68 seeds it with edit for the roles named Owner and HR Administrator, here
-- for the existing tenants and in create-tenant.ts and seed.sql for new ones,
-- before any policy asks for it (20261222000200 comes after this file). Until
-- now the time zone and the language were the raw list of «Configuración del
-- sistema», under admin.manage_config (edit); so every live role that holds
-- admin.manage_config (edit) gets the new key with edit as well, and nobody
-- who manages the configuration today loses the two settings. The proof at the
-- end fails the migration if a role misses the key, or if a role would hold it
-- without the Admin Center (safeguard 4).

INSERT INTO public.rbp_permission_catalog (key, action, module, category, requires_admin_center, sensitive) VALUES
  ('admin.manage_company_settings', 'view', 'platform', 'admin', true, false),
  ('admin.manage_company_settings', 'edit', 'platform', 'admin', true, false);

-- backfill:begin
INSERT INTO public.role_permissions (tenant_id, role_id, permission_key, action)
SELECT DISTINCT pr.tenant_id, pr.id, 'admin.manage_company_settings', 'edit'::public.rbp_action
FROM public.permission_roles pr
WHERE pr.deleted_at IS NULL
  AND (pr.name IN ('Owner', 'HR Administrator')
       OR EXISTS (
         SELECT 1 FROM public.role_permissions cfg
         WHERE cfg.role_id = pr.id AND cfg.tenant_id = pr.tenant_id
           AND cfg.permission_key = 'admin.manage_config' AND cfg.action = 'edit' AND cfg.deleted_at IS NULL
       ))
  AND NOT EXISTS (
    SELECT 1 FROM public.role_permissions mine
    WHERE mine.role_id = pr.id AND mine.permission_key = 'admin.manage_company_settings'
      AND mine.action = 'edit' AND mine.deleted_at IS NULL
  );
-- backfill:end

-- ─── The proof ───────────────────────────────────────────────────────────────
-- Every live Owner and HR Administrator role, and every live role with
-- admin.manage_config (edit), holds admin.manage_company_settings (edit); and
-- safeguard 4 holds for every role.

DO $$
DECLARE
  v_missing text;
  v_bad text;
BEGIN
  SELECT string_agg(pr.tenant_id::text || ' ' || pr.name, '; ')
  INTO v_missing
  FROM public.permission_roles pr
  WHERE pr.deleted_at IS NULL
    AND (pr.name IN ('Owner', 'HR Administrator')
         OR EXISTS (
           SELECT 1 FROM public.role_permissions cfg
           WHERE cfg.role_id = pr.id AND cfg.tenant_id = pr.tenant_id
             AND cfg.permission_key = 'admin.manage_config' AND cfg.action = 'edit' AND cfg.deleted_at IS NULL
         ))
    AND NOT EXISTS (
      SELECT 1 FROM public.role_permissions mine
      WHERE mine.role_id = pr.id AND mine.permission_key = 'admin.manage_company_settings'
        AND mine.action = 'edit' AND mine.deleted_at IS NULL
    );
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION 'D68: roles without admin.manage_company_settings (edit): %', v_missing;
  END IF;

  SELECT string_agg(pr.tenant_id::text || ' ' || pr.name || ': ' || public.rbp_hub_access_violation(pr.tenant_id, pr.id), '; ')
  INTO v_bad
  FROM public.permission_roles pr
  WHERE pr.deleted_at IS NULL AND public.rbp_hub_access_violation(pr.tenant_id, pr.id) IS NOT NULL;
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'D68: roles with an Admin Center key and no admin_center.access: %', v_bad;
  END IF;
END;
$$;

-- D66 (Phase 11 PR 5e, decision 6 of section (f)): the key
-- admin.manage_object_config («Configurar objetos» and «Configurar Employee
-- Central»), levels view and edit, category admin, module platform and
-- requires_admin_center. Reading a draft of a tenant's field configuration
-- asks view or edit; writing a draft and publishing it ask edit (the policies
-- and mdf_config_publish() of 20261218000300). The key counts in RBP
-- safeguard 4 (requires_admin_center).
--
-- Decision 6 seeds the new key with edit for the roles named Owner and HR
-- Administrator, here for the existing tenants and in create-tenant.ts and
-- seed.sql for new ones, before any policy asks for it. No role held this
-- configuration before (5e adds it), so nobody loses access. The existing
-- keys keep edit only, and admin.manage_config is not touched (its split is
-- PR 5f). The seeded roles hold admin_center.access (create-tenant.ts), so
-- safeguard 4 still holds; the check at the end proves both, and the
-- migration fails instead of granting the key to a role without the Admin
-- Center.

INSERT INTO public.rbp_permission_catalog (key, action, module, category, requires_admin_center, sensitive) VALUES
  ('admin.manage_object_config', 'view', 'platform', 'admin', true, false),
  ('admin.manage_object_config', 'edit', 'platform', 'admin', true, false);

-- backfill:begin
INSERT INTO public.role_permissions (tenant_id, role_id, permission_key, action)
SELECT pr.tenant_id, pr.id, 'admin.manage_object_config', 'edit'
FROM public.permission_roles pr
WHERE pr.deleted_at IS NULL
  AND pr.name IN ('Owner', 'HR Administrator')
  AND NOT EXISTS (
    SELECT 1 FROM public.role_permissions mine
    WHERE mine.role_id = pr.id AND mine.permission_key = 'admin.manage_object_config'
      AND mine.action = 'edit' AND mine.deleted_at IS NULL
  );
-- backfill:end

DO $$
DECLARE
  v_missing text;
  v_bad text;
BEGIN
  SELECT string_agg(pr.tenant_id::text || ' ' || pr.name, '; ')
  INTO v_missing
  FROM public.permission_roles pr
  WHERE pr.deleted_at IS NULL
    AND pr.name IN ('Owner', 'HR Administrator')
    AND NOT EXISTS (
      SELECT 1 FROM public.role_permissions mine
      WHERE mine.role_id = pr.id AND mine.permission_key = 'admin.manage_object_config'
        AND mine.action = 'edit' AND mine.deleted_at IS NULL
    );
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION 'D66: Owner or HR Administrator roles without admin.manage_object_config (edit): %', v_missing;
  END IF;
  SELECT string_agg(pr.tenant_id::text || ' ' || pr.name || ': ' || public.rbp_hub_access_violation(pr.tenant_id, pr.id), '; ')
  INTO v_bad
  FROM public.permission_roles pr
  WHERE pr.deleted_at IS NULL AND public.rbp_hub_access_violation(pr.tenant_id, pr.id) IS NOT NULL;
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'D66: roles with admin.manage_object_config and no admin_center.access: %', v_bad;
  END IF;
END;
$$;

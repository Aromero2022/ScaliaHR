-- D64, Phase 11 PR 3a: the key admin.manage_modules («Módulos activos»),
-- levels view and edit, category admin, module platform (never gated by a
-- module flag, so a tenant can always switch a module back on) and
-- requires_admin_center. As accepted on 2026-12-06, it is seeded with edit to
-- the Owner and HR Administrator roles of every tenant (by name and
-- is_admin_role, as 20261206000500 does); create-tenant.ts and seed.sql seed
-- new tenants the same way. tenant_modules' policies ask view or edit to read
-- and edit to write. The tool itself comes in PR 3b.

INSERT INTO public.rbp_permission_catalog (key, action, module, category, requires_admin_center, sensitive) VALUES
  ('admin.manage_modules', 'view', 'platform', 'admin', true, false),
  ('admin.manage_modules', 'edit', 'platform', 'admin', true, false);

-- backfill:begin
INSERT INTO public.role_permissions (tenant_id, role_id, permission_key, action)
SELECT pr.tenant_id, pr.id, 'admin.manage_modules', 'edit'::public.rbp_action
FROM public.permission_roles pr
WHERE pr.name IN ('Owner', 'HR Administrator')
  AND pr.is_admin_role
  AND pr.deleted_at IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM public.role_permissions rp
    WHERE rp.role_id = pr.id AND rp.permission_key = 'admin.manage_modules'
      AND rp.action = 'edit'::public.rbp_action AND rp.deleted_at IS NULL
  );
-- backfill:end

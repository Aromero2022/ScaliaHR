-- D65, Phase 11 PR 4a: the key admin.manage_picklists («Picklist Center»),
-- levels view and edit, category admin, module platform and
-- requires_admin_center. As accepted on 2026-12-07 (decision 2), it is seeded
-- with edit to the Owner and HR Administrator roles of every tenant (by name
-- and is_admin_role, as 20261209000400 does); create-tenant.ts and seed.sql
-- seed new tenants the same way. Reading picklists needs no key: every member
-- of the tenant reads them. Writing asks edit (20261211000100's policies).

INSERT INTO public.rbp_permission_catalog (key, action, module, category, requires_admin_center, sensitive) VALUES
  ('admin.manage_picklists', 'view', 'platform', 'admin', true, false),
  ('admin.manage_picklists', 'edit', 'platform', 'admin', true, false);

-- backfill:begin
INSERT INTO public.role_permissions (tenant_id, role_id, permission_key, action)
SELECT pr.tenant_id, pr.id, 'admin.manage_picklists', 'edit'::public.rbp_action
FROM public.permission_roles pr
WHERE pr.name IN ('Owner', 'HR Administrator')
  AND pr.is_admin_role
  AND pr.deleted_at IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM public.role_permissions rp
    WHERE rp.role_id = pr.id AND rp.permission_key = 'admin.manage_picklists'
      AND rp.action = 'edit'::public.rbp_action AND rp.deleted_at IS NULL
  );
-- backfill:end

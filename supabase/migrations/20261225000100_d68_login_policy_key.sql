-- D68 (Phase 11 PR 6b-3, items 4 and 5, decision 2): the key
-- admin.manage_login_policy («Contraseña e inicio de sesión»: the tenant's
-- password rules and who must use MFA), levels view and edit, category admin,
-- module platform, requires_admin_center and not sensitive. View reads the
-- screen; edit saves it, asks everyone to change their password and reads the
-- counts the two confirmations show (the policies and functions of
-- 20261225000200 ask edit and AAL2). The key counts in RBP safeguard 4
-- (requires_admin_center).
--
-- D68 seeds it with edit for the roles named Owner and HR Administrator, here
-- for the existing tenants, in create-tenant.ts for new ones and in seed.sql
-- for the demo tenant, before any policy asks for it (20261225000200 comes
-- after this file). Unlike 6a's key, it does not follow admin.manage_config:
-- no screen showed or edited the password rules before (the rows
-- «Configuración del sistema» listed were read by nothing), and edit can mark
-- every account of the tenant. The proof at the end fails the migration if a
-- role misses the key, or if a role would hold it without the Admin Center
-- (safeguard 4).

INSERT INTO public.rbp_permission_catalog (key, action, module, category, requires_admin_center, sensitive) VALUES
  ('admin.manage_login_policy', 'view', 'platform', 'admin', true, false),
  ('admin.manage_login_policy', 'edit', 'platform', 'admin', true, false);

-- backfill:begin
INSERT INTO public.role_permissions (tenant_id, role_id, permission_key, action)
SELECT pr.tenant_id, pr.id, 'admin.manage_login_policy', 'edit'::public.rbp_action
FROM public.permission_roles pr
WHERE pr.deleted_at IS NULL
  AND pr.name IN ('Owner', 'HR Administrator')
  AND NOT EXISTS (
    SELECT 1 FROM public.role_permissions mine
    WHERE mine.role_id = pr.id AND mine.permission_key = 'admin.manage_login_policy'
      AND mine.action = 'edit' AND mine.deleted_at IS NULL
  );
-- backfill:end

-- ─── The proof ───────────────────────────────────────────────────────────────
-- The key is in the catalog with view and edit; every live Owner and HR
-- Administrator role holds it (edit); and safeguard 4 holds for every role.

DO $$
DECLARE
  v_levels text;
  v_missing text;
  v_bad text;
BEGIN
  SELECT string_agg(c.action::text, ', ' ORDER BY c.action::text)
  INTO v_levels
  FROM public.rbp_permission_catalog c
  WHERE c.key = 'admin.manage_login_policy';
  IF v_levels IS DISTINCT FROM 'edit, view' THEN
    RAISE EXCEPTION 'D68: admin.manage_login_policy in the catalog with %, not view and edit', coalesce(v_levels, 'no level');
  END IF;

  SELECT string_agg(pr.tenant_id::text || ' ' || pr.name, '; ')
  INTO v_missing
  FROM public.permission_roles pr
  WHERE pr.deleted_at IS NULL
    AND pr.name IN ('Owner', 'HR Administrator')
    AND NOT EXISTS (
      SELECT 1 FROM public.role_permissions mine
      WHERE mine.role_id = pr.id AND mine.permission_key = 'admin.manage_login_policy'
        AND mine.action = 'edit' AND mine.deleted_at IS NULL
    );
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION 'D68: roles without admin.manage_login_policy (edit): %', v_missing;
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

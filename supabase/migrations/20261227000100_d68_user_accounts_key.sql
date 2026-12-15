-- D68 (Phase 11 PR 6d-1, item 7b, decision 2): the key
-- admin.manage_user_accounts («Cuentas de usuario», SuccessFactors' Reset User
-- Account), levels view and edit, category admin, module platform,
-- requires_admin_center and sensitive. View lists the locked accounts of the
-- tenant; edit unlocks them, and in PR 6e resets passwords and factors
-- (locked_accounts() and unlock_account() of 20261227000200 ask the key and
-- AAL2 themselves). It is sensitive because edit acts on another person's
-- account. The key counts in RBP safeguard 4 (requires_admin_center); being of
-- the admin category, safeguard 2 already keeps it from «Todos los empleados»
-- and from dynamic groups.
--
-- D68 seeds it with edit for the roles named Owner and HR Administrator, here
-- for the existing tenants, in create-tenant.ts for new ones and in seed.sql
-- for the demo tenant, before any function asks for it (20261227000200 comes
-- after this file). The proof at the end fails the migration if a role misses
-- the key, or if a role would hold it without the Admin Center (safeguard 4).

INSERT INTO public.rbp_permission_catalog (key, action, module, category, requires_admin_center, sensitive) VALUES
  ('admin.manage_user_accounts', 'view', 'platform', 'admin', true, true),
  ('admin.manage_user_accounts', 'edit', 'platform', 'admin', true, true);

-- backfill:begin
INSERT INTO public.role_permissions (tenant_id, role_id, permission_key, action)
SELECT pr.tenant_id, pr.id, 'admin.manage_user_accounts', 'edit'::public.rbp_action
FROM public.permission_roles pr
WHERE pr.deleted_at IS NULL
  AND pr.name IN ('Owner', 'HR Administrator')
  AND NOT EXISTS (
    SELECT 1 FROM public.role_permissions mine
    WHERE mine.role_id = pr.id AND mine.permission_key = 'admin.manage_user_accounts'
      AND mine.action = 'edit' AND mine.deleted_at IS NULL
  );
-- backfill:end

-- ─── The proof ───────────────────────────────────────────────────────────────
-- The key is in the catalog with view and edit, both sensitive; every live
-- Owner and HR Administrator role holds it (edit); and safeguard 4 holds for
-- every role.

DO $$
DECLARE
  v_levels text;
  v_missing text;
  v_bad text;
BEGIN
  SELECT string_agg(c.action::text || CASE WHEN c.sensitive THEN '' ELSE ' (not sensitive)' END, ', ' ORDER BY c.action::text)
  INTO v_levels
  FROM public.rbp_permission_catalog c
  WHERE c.key = 'admin.manage_user_accounts';
  IF v_levels IS DISTINCT FROM 'edit, view' THEN
    RAISE EXCEPTION 'D68: admin.manage_user_accounts in the catalog with %, not view and edit, both sensitive',
      coalesce(v_levels, 'no level');
  END IF;

  SELECT string_agg(pr.tenant_id::text || ' ' || pr.name, '; ')
  INTO v_missing
  FROM public.permission_roles pr
  WHERE pr.deleted_at IS NULL
    AND pr.name IN ('Owner', 'HR Administrator')
    AND NOT EXISTS (
      SELECT 1 FROM public.role_permissions mine
      WHERE mine.role_id = pr.id AND mine.permission_key = 'admin.manage_user_accounts'
        AND mine.action = 'edit' AND mine.deleted_at IS NULL
    );
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION 'D68: roles without admin.manage_user_accounts (edit): %', v_missing;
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

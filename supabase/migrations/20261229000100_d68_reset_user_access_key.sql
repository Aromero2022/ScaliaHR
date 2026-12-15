-- D68 (Phase 11 PR 6e-1, item 7d; the user's decision of 2026-12-15, which
-- amends decision 2): the key admin.reset_user_access, its own key for HR's
-- reset (SuccessFactors' Reset User Passwords), levels view and edit,
-- category admin, module platform, requires_admin_center and sensitive. Edit
-- sets a temporary password for an account without a real address (6e-1). The
-- ROADMAP plans the link for an account with one (6e-2) and the factors (6e-3)
-- on this key as well.
-- admin.manage_user_accounts (6d-1) keeps the locked accounts and the unlock.
-- It is sensitive because edit takes over another person's sign-in. The key
-- counts in RBP safeguard 4 (requires_admin_center); being of the admin
-- category, safeguard 2 already keeps it from «Todos los empleados» and from
-- dynamic groups.
--
-- Seeded with edit for the roles named Owner and HR Administrator, as 6d-1's
-- key was: here for the existing tenants, in create-tenant.ts for new ones and
-- in seed.sql for the demo tenant, before any function asks for it
-- (20261229000200 comes after this file). The proof at the end fails the
-- migration if a role misses the key, or if a role would hold it without the
-- Admin Center (safeguard 4).

INSERT INTO public.rbp_permission_catalog (key, action, module, category, requires_admin_center, sensitive) VALUES
  ('admin.reset_user_access', 'view', 'platform', 'admin', true, true),
  ('admin.reset_user_access', 'edit', 'platform', 'admin', true, true);

-- backfill:begin
INSERT INTO public.role_permissions (tenant_id, role_id, permission_key, action)
SELECT pr.tenant_id, pr.id, 'admin.reset_user_access', 'edit'::public.rbp_action
FROM public.permission_roles pr
WHERE pr.deleted_at IS NULL
  AND pr.name IN ('Owner', 'HR Administrator')
  AND NOT EXISTS (
    SELECT 1 FROM public.role_permissions mine
    WHERE mine.role_id = pr.id AND mine.permission_key = 'admin.reset_user_access'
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
  WHERE c.key = 'admin.reset_user_access';
  IF v_levels IS DISTINCT FROM 'edit, view' THEN
    RAISE EXCEPTION 'D68: admin.reset_user_access in the catalog with %, not view and edit, both sensitive',
      coalesce(v_levels, 'no level');
  END IF;

  SELECT string_agg(pr.tenant_id::text || ' ' || pr.name, '; ')
  INTO v_missing
  FROM public.permission_roles pr
  WHERE pr.deleted_at IS NULL
    AND pr.name IN ('Owner', 'HR Administrator')
    AND NOT EXISTS (
      SELECT 1 FROM public.role_permissions mine
      WHERE mine.role_id = pr.id AND mine.permission_key = 'admin.reset_user_access'
        AND mine.action = 'edit' AND mine.deleted_at IS NULL
    );
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION 'D68: roles without admin.reset_user_access (edit): %', v_missing;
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

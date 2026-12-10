-- D66 (Phase 11 PR 5d, decision 6 of section (f)): the key
-- ec.manage_job_structure («Estructura de puestos»), levels view and edit,
-- category admin, module ec and requires_admin_center. Writing a job family,
-- job role or job classification asks edit (the rbp_insert and rbp_update
-- policies of 20261217000300); listing which are in use asks view or edit.
-- The key counts in RBP safeguard 4 (requires_admin_center).
--
-- Nobody loses access: since PR 5a the three tables were written by whoever
-- held ec.manage_org_structure. Every live role that holds
-- ec.manage_org_structure at a level receives ec.manage_job_structure at the
-- same level here; create-tenant.ts and seed.sql seed new tenants the same
-- way. ec.manage_org_structure requires the Admin Center, so those roles
-- already hold admin_center.access and safeguard 4 still holds; the check at
-- the end proves both.

INSERT INTO public.rbp_permission_catalog (key, action, module, category, requires_admin_center, sensitive) VALUES
  ('ec.manage_job_structure', 'view', 'ec', 'admin', true, false),
  ('ec.manage_job_structure', 'edit', 'ec', 'admin', true, false);

-- backfill:begin
INSERT INTO public.role_permissions (tenant_id, role_id, permission_key, action)
SELECT DISTINCT rp.tenant_id, rp.role_id, 'ec.manage_job_structure', rp.action
FROM public.role_permissions rp
JOIN public.permission_roles pr ON pr.id = rp.role_id AND pr.tenant_id = rp.tenant_id AND pr.deleted_at IS NULL
WHERE rp.permission_key = 'ec.manage_org_structure'
  AND rp.deleted_at IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM public.role_permissions mine
    WHERE mine.role_id = rp.role_id AND mine.permission_key = 'ec.manage_job_structure'
      AND mine.action = rp.action AND mine.deleted_at IS NULL
  );
-- backfill:end

DO $$
DECLARE
  v_missing text;
  v_bad text;
BEGIN
  SELECT string_agg(rp.tenant_id::text || ' ' || pr.name || ': ' || rp.action::text, '; ')
  INTO v_missing
  FROM public.role_permissions rp
  JOIN public.permission_roles pr ON pr.id = rp.role_id AND pr.tenant_id = rp.tenant_id AND pr.deleted_at IS NULL
  WHERE rp.permission_key = 'ec.manage_org_structure' AND rp.deleted_at IS NULL
    AND NOT EXISTS (
      SELECT 1 FROM public.role_permissions mine
      WHERE mine.role_id = rp.role_id AND mine.permission_key = 'ec.manage_job_structure'
        AND mine.action = rp.action AND mine.deleted_at IS NULL
    );
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION 'D66: roles with ec.manage_org_structure and without ec.manage_job_structure: %', v_missing;
  END IF;
  SELECT string_agg(pr.tenant_id::text || ' ' || pr.name || ': ' || public.rbp_hub_access_violation(pr.tenant_id, pr.id), '; ')
  INTO v_bad
  FROM public.permission_roles pr
  WHERE pr.deleted_at IS NULL AND public.rbp_hub_access_violation(pr.tenant_id, pr.id) IS NOT NULL;
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'D66: roles with ec.manage_job_structure and no admin_center.access: %', v_bad;
  END IF;
END;
$$;

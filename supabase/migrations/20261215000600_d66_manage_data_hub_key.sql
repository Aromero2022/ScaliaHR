-- D66 (Phase 11 PR 5b): «Gestionar datos» is a hub tool, so its key,
-- ec.manage_org_structure (edit), requires the Admin Center (D63, safeguard
-- 4; decision 1 of #111, D62): a live role that holds it holds
-- admin_center.access (view) too, checked at commit by
-- rbp_guard_hub_access(). The catalog row changes no grant. Every live role is
-- checked first, as 20261207002300 did, and the migration fails if one does
-- not comply, so nothing is stripped silently (the seeded Owner and HR
-- Administrator roles hold both).

UPDATE public.rbp_permission_catalog
SET requires_admin_center = true
WHERE key = 'ec.manage_org_structure' AND action = 'edit';

DO $$
DECLARE
  v_bad text;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.rbp_permission_catalog
    WHERE key = 'ec.manage_org_structure' AND action = 'edit' AND requires_admin_center
  ) THEN
    RAISE EXCEPTION 'D66: ec.manage_org_structure (edit) is not in the catalog as a hub key';
  END IF;
  SELECT string_agg(pr.tenant_id::text || ' ' || pr.name || ': ' || public.rbp_hub_access_violation(pr.tenant_id, pr.id), '; ')
  INTO v_bad
  FROM public.permission_roles pr
  WHERE pr.deleted_at IS NULL AND public.rbp_hub_access_violation(pr.tenant_id, pr.id) IS NOT NULL;
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'D66: roles with ec.manage_org_structure (edit) and no admin_center.access: %', v_bad;
  END IF;
END;
$$;

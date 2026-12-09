-- D66 (Phase 11 PR 5c, decision 9 of section (c)): the key
-- ec.manage_event_reasons («Motivos del evento»), levels view and edit,
-- category admin, module ec and requires_admin_center. Writing the reasons asks
-- edit (the rbp_insert and rbp_update policies of event_reasons); listing which are in use asks view or
-- edit. The key counts in RBP safeguard 4 (requires_admin_center).
--
-- Nobody loses access: until now the reasons were the values of the system
-- picklist event_reason, written by whoever held admin.manage_picklists. Every
-- live role that holds admin.manage_picklists at a level receives
-- ec.manage_event_reasons at the same level here; create-tenant.ts and
-- seed.sql seed new tenants the same way. Those roles already hold
-- admin_center.access (admin.manage_picklists requires the Admin Center), so
-- safeguard 4 still holds; the check at the end proves it.

INSERT INTO public.rbp_permission_catalog (key, action, module, category, requires_admin_center, sensitive) VALUES
  ('ec.manage_event_reasons', 'view', 'ec', 'admin', true, false),
  ('ec.manage_event_reasons', 'edit', 'ec', 'admin', true, false);

-- backfill:begin
INSERT INTO public.role_permissions (tenant_id, role_id, permission_key, action)
SELECT DISTINCT rp.tenant_id, rp.role_id, 'ec.manage_event_reasons', rp.action
FROM public.role_permissions rp
JOIN public.permission_roles pr ON pr.id = rp.role_id AND pr.tenant_id = rp.tenant_id AND pr.deleted_at IS NULL
WHERE rp.permission_key = 'admin.manage_picklists'
  AND rp.deleted_at IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM public.role_permissions mine
    WHERE mine.role_id = rp.role_id AND mine.permission_key = 'ec.manage_event_reasons'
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
  WHERE rp.permission_key = 'admin.manage_picklists' AND rp.deleted_at IS NULL
    AND NOT EXISTS (
      SELECT 1 FROM public.role_permissions mine
      WHERE mine.role_id = rp.role_id AND mine.permission_key = 'ec.manage_event_reasons'
        AND mine.action = rp.action AND mine.deleted_at IS NULL
    );
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION 'D66: roles with admin.manage_picklists and without ec.manage_event_reasons: %', v_missing;
  END IF;
  SELECT string_agg(pr.tenant_id::text || ' ' || pr.name || ': ' || public.rbp_hub_access_violation(pr.tenant_id, pr.id), '; ')
  INTO v_bad
  FROM public.permission_roles pr
  WHERE pr.deleted_at IS NULL AND public.rbp_hub_access_violation(pr.tenant_id, pr.id) IS NOT NULL;
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'D66: roles with ec.manage_event_reasons and no admin_center.access: %', v_bad;
  END IF;
END;
$$;

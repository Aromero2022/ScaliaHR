-- D63, Phase 11 PR 2b: «Todos los empleados» becomes the dynamic system group
-- and «All Managers» a dynamic group with «Tiene reportes directos» (G7).
--
-- First, every live grant either group holds is checked against safeguard 2
-- as dynamic groups get it (no is_admin_role role, no administrator key, a
-- sensitive key only with self, direct_reports or all_reports): if one does
-- not comply the migration fails, so nothing is stripped silently. Today's
-- seed complies (Employee (Self-Service) is all self, Manager all
-- direct_reports).
--
-- Then each tenant's system group (is_system, set on «All Employees» by
-- 20261207000800) becomes dynamic with no criteria, and «All Managers» (by
-- name, not the system group) dynamic with one criterion. Their members until
-- now were written by hand (create-tenant.ts, seed.sql); they become
-- source = criteria, and the refresh (20261208000400) runs at this
-- migration's commit for both groups: whoever matches stays, whoever does not
-- (an inactive person still listed) is soft-deleted, whoever was missing is
-- added. A tenant that renamed «All Managers» keeps that group static, and
-- the administrator makes it dynamic from «Gestionar grupos».

DO $$
DECLARE
  v_bad text;
BEGIN
  SELECT string_agg(pg.tenant_id::text || ' ' || pg.name || ' / ' || pr.name || ': '
                    || public.rbp_system_group_violation(rg.tenant_id, rg.role_id, rg.target_population::text), '; ')
  INTO v_bad
  FROM public.role_grants rg
  JOIN public.permission_groups pg
    ON pg.tenant_id = rg.tenant_id AND pg.id = rg.granted_group_id AND pg.deleted_at IS NULL
   AND (pg.is_system OR pg.name = 'All Managers')
  JOIN public.permission_roles pr ON pr.tenant_id = rg.tenant_id AND pr.id = rg.role_id AND pr.deleted_at IS NULL
  WHERE rg.deleted_at IS NULL
    AND public.rbp_system_group_violation(rg.tenant_id, rg.role_id, rg.target_population::text) IS NOT NULL;
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'D63 safeguard 2: grants that a dynamic group may not hold: %', v_bad;
  END IF;
END;
$$;

UPDATE public.group_members gm SET source = 'criteria'
FROM public.permission_groups pg
WHERE pg.tenant_id = gm.tenant_id AND pg.id = gm.group_id AND pg.deleted_at IS NULL
  AND (pg.is_system OR pg.name = 'All Managers');

UPDATE public.permission_groups SET kind = 'dynamic'
WHERE deleted_at IS NULL AND (is_system OR name = 'All Managers');

INSERT INTO public.permission_group_criteria (tenant_id, group_id, has_direct_reports)
SELECT pg.tenant_id, pg.id, true
FROM public.permission_groups pg
WHERE pg.deleted_at IS NULL AND pg.name = 'All Managers' AND NOT pg.is_system;

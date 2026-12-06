-- D63, Phase 11 PR 2a, safeguard 2: what «Todos los empleados» may receive.
--
-- The system group (is_system, 20261207000800; still static until PR 2b)
-- receives no is_admin_role role, no administrator-category key with any
-- population, and a sensitive key only with «self», «direct_reports» or
-- «all_reports», never «all», «same_department» or (PR 2b) a group. Checked in
-- both directions, before the write: a grant of such a role to the system
-- group, and a permission added to a role granted to it. PR 2b extends the
-- same rule to dynamic groups.
--
-- The platform's sessions are exempt, as for safeguard 1. The grants that
-- exist now are checked first and the migration fails if one does not comply,
-- so nothing is stripped silently; the seed's (Employee (Self-Service), all
-- «self») complies.
--
-- A refusal is P0001, rbp.system_group (DETAIL: the pair, or is_admin_role).

-- The rule, for one (role, population) handed to the system group: the first
-- thing that does not comply, or NULL.
CREATE FUNCTION public.rbp_system_group_violation(p_tenant_id uuid, p_role_id uuid, p_population text)
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT v FROM (
    SELECT 'is_admin_role' AS v, 0 AS o FROM public.permission_roles pr
    WHERE pr.tenant_id = p_tenant_id AND pr.id = p_role_id AND pr.is_admin_role
    UNION ALL
    SELECT rp.permission_key || ':' || rp.action::text, 1
    FROM public.role_permissions rp
    JOIN public.rbp_permission_catalog c ON c.key = rp.permission_key AND c.action = rp.action
    WHERE rp.tenant_id = p_tenant_id AND rp.role_id = p_role_id AND rp.deleted_at IS NULL
      AND (c.category = 'admin'
           OR (c.sensitive AND p_population NOT IN ('self', 'direct_reports', 'all_reports')))
  ) x ORDER BY o, v LIMIT 1;
$$;

REVOKE ALL ON FUNCTION public.rbp_system_group_violation(uuid, uuid, text) FROM PUBLIC, anon, authenticated, service_role, prisma_app;

DO $$
DECLARE
  v_bad text;
BEGIN
  SELECT string_agg(pg.tenant_id::text || ' ' || pr.name || ': ' || public.rbp_system_group_violation(rg.tenant_id, rg.role_id, rg.target_population::text), '; ')
  INTO v_bad
  FROM public.role_grants rg
  JOIN public.permission_groups pg ON pg.tenant_id = rg.tenant_id AND pg.id = rg.granted_group_id AND pg.is_system AND pg.deleted_at IS NULL
  JOIN public.permission_roles pr ON pr.tenant_id = rg.tenant_id AND pr.id = rg.role_id AND pr.deleted_at IS NULL
  WHERE rg.deleted_at IS NULL
    AND public.rbp_system_group_violation(rg.tenant_id, rg.role_id, rg.target_population::text) IS NOT NULL;
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'D63 safeguard 2: grants to «All Employees» that do not comply: %', v_bad;
  END IF;
END;
$$;

CREATE FUNCTION public.rbp_guard_system_group()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_bad text;
BEGIN
  IF public.rbp_writer_is_platform() THEN
    RETURN NEW;
  END IF;

  IF TG_TABLE_NAME = 'role_grants' THEN
    IF EXISTS (SELECT 1 FROM public.permission_groups pg
               WHERE pg.tenant_id = NEW.tenant_id AND pg.id = NEW.granted_group_id AND pg.is_system) THEN
      v_bad := public.rbp_system_group_violation(NEW.tenant_id, NEW.role_id, NEW.target_population::text);
    END IF;
  ELSE -- role_permissions: the new key, against each live grant of the role to the system group
    SELECT NEW.permission_key || ':' || NEW.action::text INTO v_bad
    FROM public.role_grants rg
    JOIN public.permission_groups pg
      ON pg.tenant_id = rg.tenant_id AND pg.id = rg.granted_group_id AND pg.is_system AND pg.deleted_at IS NULL
    JOIN public.rbp_permission_catalog c ON c.key = NEW.permission_key AND c.action = NEW.action
    WHERE rg.tenant_id = NEW.tenant_id AND rg.role_id = NEW.role_id AND rg.deleted_at IS NULL
      AND (c.category = 'admin'
           OR (c.sensitive AND rg.target_population::text NOT IN ('self', 'direct_reports', 'all_reports')))
    LIMIT 1;
  END IF;

  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'rbp.system_group', DETAIL = v_bad;
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.rbp_guard_system_group() FROM PUBLIC, anon, authenticated, service_role, prisma_app;

CREATE TRIGGER role_grants_guard_system_group BEFORE INSERT ON public.role_grants
  FOR EACH ROW EXECUTE FUNCTION public.rbp_guard_system_group();
CREATE TRIGGER role_permissions_guard_system_group BEFORE INSERT ON public.role_permissions
  FOR EACH ROW EXECUTE FUNCTION public.rbp_guard_system_group();

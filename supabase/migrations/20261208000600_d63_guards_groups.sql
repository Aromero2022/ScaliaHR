-- D63, Phase 11 PR 2b: the safeguards cover groups, members, criteria and the
-- population «Un grupo».
--
-- Who writes a member: a static group's members are written by hand
-- (source = manual); a dynamic group's (and «Todos los empleados»'s) only by
-- the refresh (source = criteria), recognized by its mark (20261208000400).
-- rbp_member_guard refuses, from any guarded session, source = criteria
-- without the mark, a member added by hand to a dynamic group, a member of a
-- dynamic group removed without the mark, and any change of source. A
-- deferred trigger checks at commit that no live member is left in a dynamic
-- group without a live criterion (only the system group means everyone).
--
-- 1. Grant only what you hold, extended:
--    - the refresh's writes (marked) are not a person handing out; what they
--      hand out was checked when the criteria were written, below;
--    - a grant to the population «Un grupo» needs a live target group, and
--      what it hands out is covered by «all» only (rbp_population_covers);
--    - a member added to a group that is the target of a grant widens that
--      grant's population: the writer holds the role's permissions with «all»;
--    - a criterion written (added, or removed: removing one widens the AND)
--      hands out what the group is granted, for the populations of its grants,
--      and what grants targeting it reach, with «all».
-- 2. What dynamic groups may receive: the rule of «Todos los empleados»
--    (20261207002100), for every live dynamic group, in both directions;
--    rbp.dynamic_group for a dynamic group, rbp.system_group for the system one.
-- 3. The tenant keeps an administrator only through a static group or «Todos
--    los empleados», never a dynamic group, which a job change could empty.
-- 5. Tenant isolation: the new table has composite FKs and RLS by tenant
--    (20261208000200); the refresh filters the queued tenant in every
--    statement.
-- 7. A group in use is not deactivated: a live grant naming it as
--    granted_group_id or target_group_id.
--
-- group_members' SELECT also opens to admin.manage_permission_groups (edit),
-- so «Gestionar grupos» can read the members it removes (observation of PR 2a).

-- ── Members: who writes them ──────────────────────────────────────────
CREATE FUNCTION public.rbp_member_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_dynamic boolean;
BEGIN
  IF public.rbp_writer_is_platform() OR rbp_refresh.marked() THEN
    RETURN NEW;
  END IF;
  SELECT pg.is_system OR pg.kind = 'dynamic' INTO v_dynamic
  FROM public.permission_groups pg WHERE pg.tenant_id = NEW.tenant_id AND pg.id = NEW.group_id;

  IF TG_OP = 'INSERT' THEN
    IF NEW.source <> 'manual' THEN
      RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'rbp.member_source';
    END IF;
    IF v_dynamic THEN
      RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'rbp.member_dynamic_group';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.source IS DISTINCT FROM OLD.source THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'rbp.member_source';
  END IF;
  IF v_dynamic AND OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'rbp.member_dynamic_group';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.rbp_member_guard() FROM PUBLIC, anon, authenticated, service_role, prisma_app;

CREATE TRIGGER group_members_member_guard BEFORE INSERT OR UPDATE ON public.group_members
  FOR EACH ROW EXECUTE FUNCTION public.rbp_member_guard();

-- At commit: a live member of a dynamic group with no live criterion is refused.
CREATE FUNCTION public.rbp_guard_dynamic_group_empty()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  -- The group first (one row, one index probe for its criteria), then one live
  -- member: a refresh that adds N members costs N probes, not N scans.
  IF EXISTS (
    SELECT 1 FROM public.permission_groups pg
    WHERE pg.tenant_id = NEW.tenant_id AND pg.id = NEW.group_id
      AND pg.kind = 'dynamic' AND NOT pg.is_system
      AND NOT EXISTS (SELECT 1 FROM public.permission_group_criteria c
                      WHERE c.tenant_id = pg.tenant_id AND c.group_id = pg.id AND c.deleted_at IS NULL)
      AND EXISTS (SELECT 1 FROM public.group_members gm
                  WHERE gm.tenant_id = pg.tenant_id AND gm.group_id = pg.id AND gm.deleted_at IS NULL))
  THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'rbp.dynamic_group_without_criteria';
  END IF;
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.rbp_guard_dynamic_group_empty() FROM PUBLIC, anon, authenticated, service_role, prisma_app;

CREATE CONSTRAINT TRIGGER group_members_guard_dynamic_empty AFTER INSERT OR UPDATE ON public.group_members
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.rbp_guard_dynamic_group_empty();

-- ── Safeguard 1 ───────────────────────────────────────────────────────
-- The first (key, action) of what a group hands out that the writer does not
-- hold: for each live grant to the group, with its population; for each live
-- grant targeting it, with «all».
CREATE FUNCTION public.rbp_group_missing_for_writer(p_tenant_id uuid, p_group_id uuid, p_writer uuid)
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT rp.permission_key || ':' || rp.action::text
  FROM public.role_grants rg
  JOIN public.permission_roles pr ON pr.tenant_id = rg.tenant_id AND pr.id = rg.role_id AND pr.deleted_at IS NULL
  JOIN public.role_permissions rp ON rp.tenant_id = rg.tenant_id AND rp.role_id = rg.role_id AND rp.deleted_at IS NULL
  WHERE rg.tenant_id = p_tenant_id AND rg.deleted_at IS NULL
    AND ((rg.granted_group_id = p_group_id
          AND NOT public.rbp_person_holds(p_tenant_id, p_writer, rp.permission_key, rp.action, rp.field_key,
                                          rg.target_population::text))
      OR (rg.target_group_id = p_group_id
          AND NOT public.rbp_person_holds(p_tenant_id, p_writer, rp.permission_key, rp.action, rp.field_key, 'all')))
  ORDER BY 1 LIMIT 1;
$$;

REVOKE ALL ON FUNCTION public.rbp_group_missing_for_writer(uuid, uuid, uuid)
  FROM PUBLIC, anon, authenticated, service_role, prisma_app;

-- Is the group granted, or the target of, an is_admin_role role?
CREATE FUNCTION public.rbp_group_hands_admin_role(p_tenant_id uuid, p_group_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.role_grants rg
    JOIN public.permission_roles pr
      ON pr.tenant_id = rg.tenant_id AND pr.id = rg.role_id AND pr.deleted_at IS NULL AND pr.is_admin_role
    WHERE rg.tenant_id = p_tenant_id AND rg.deleted_at IS NULL
      AND (rg.granted_group_id = p_group_id OR rg.target_group_id = p_group_id));
$$;

REVOKE ALL ON FUNCTION public.rbp_group_hands_admin_role(uuid, uuid)
  FROM PUBLIC, anon, authenticated, service_role, prisma_app;

CREATE OR REPLACE FUNCTION public.rbp_guard_grant_what_you_hold()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_writer uuid;
  v_missing text;
  v_admin boolean := false;
BEGIN
  IF public.rbp_writer_is_platform() THEN
    RETURN NEW;
  END IF;
  -- The refresh's members: what they receive was checked when the criteria were written.
  IF TG_TABLE_NAME = 'group_members' AND rbp_refresh.marked() THEN
    RETURN NEW;
  END IF;
  -- A criterion: only its addition and its removal hand anything out.
  IF TG_TABLE_NAME = 'permission_group_criteria' AND TG_OP = 'UPDATE'
     AND NOT (OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL) THEN
    RETURN NEW;
  END IF;
  v_writer := public.current_app_user_id();
  IF v_writer IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'rbp.no_writer';
  END IF;

  IF TG_TABLE_NAME = 'role_permissions' THEN
    IF EXISTS (SELECT 1 FROM public.permission_roles pr
               WHERE pr.tenant_id = NEW.tenant_id AND pr.id = NEW.role_id AND pr.deleted_at IS NOT NULL) THEN
      RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'rbp.deactivated';
    END IF;
    -- Held at all, and for each live grant of the role with a covering population.
    IF NOT public.rbp_person_holds(NEW.tenant_id, v_writer, NEW.permission_key, NEW.action, NEW.field_key, NULL)
       OR EXISTS (
         SELECT 1 FROM public.role_grants rg
         JOIN public.permission_groups pg
           ON pg.tenant_id = rg.tenant_id AND pg.id = rg.granted_group_id AND pg.deleted_at IS NULL
         WHERE rg.tenant_id = NEW.tenant_id AND rg.role_id = NEW.role_id AND rg.deleted_at IS NULL
           AND NOT public.rbp_person_holds(NEW.tenant_id, v_writer, NEW.permission_key, NEW.action, NEW.field_key,
                                           rg.target_population::text))
    THEN
      RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'rbp.not_held',
        DETAIL = NEW.permission_key || ':' || NEW.action::text;
    END IF;
    RETURN NEW;
  END IF;

  IF TG_TABLE_NAME = 'role_grants' THEN
    IF EXISTS (SELECT 1 FROM public.permission_roles pr
               WHERE pr.tenant_id = NEW.tenant_id AND pr.id = NEW.role_id AND pr.deleted_at IS NOT NULL)
       OR EXISTS (SELECT 1 FROM public.permission_groups pg
                  WHERE pg.tenant_id = NEW.tenant_id AND pg.id IN (NEW.granted_group_id, NEW.target_group_id)
                    AND pg.deleted_at IS NOT NULL) THEN
      RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'rbp.deactivated';
    END IF;
    SELECT rp.permission_key || ':' || rp.action::text INTO v_missing
    FROM public.role_permissions rp
    WHERE rp.tenant_id = NEW.tenant_id AND rp.role_id = NEW.role_id AND rp.deleted_at IS NULL
      AND NOT public.rbp_person_holds(NEW.tenant_id, v_writer, rp.permission_key, rp.action, rp.field_key,
                                      NEW.target_population::text)
    ORDER BY 1 LIMIT 1;
    v_admin := EXISTS (SELECT 1 FROM public.permission_roles pr
                       WHERE pr.tenant_id = NEW.tenant_id AND pr.id = NEW.role_id AND pr.is_admin_role);
  ELSE -- group_members (a member) or permission_group_criteria (a criterion)
    IF EXISTS (SELECT 1 FROM public.permission_groups pg
               WHERE pg.tenant_id = NEW.tenant_id AND pg.id = NEW.group_id AND pg.deleted_at IS NOT NULL) THEN
      RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'rbp.deactivated';
    END IF;
    v_missing := public.rbp_group_missing_for_writer(NEW.tenant_id, NEW.group_id, v_writer);
    v_admin := public.rbp_group_hands_admin_role(NEW.tenant_id, NEW.group_id);
  END IF;

  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'rbp.not_held', DETAIL = v_missing;
  END IF;
  IF v_admin AND NOT public.is_tenant_admin() THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'rbp.admin_role_needs_admin';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER permission_group_criteria_guard_held BEFORE INSERT OR UPDATE ON public.permission_group_criteria
  FOR EACH ROW EXECUTE FUNCTION public.rbp_guard_grant_what_you_hold();

-- ── Safeguard 2 ───────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.rbp_guard_system_group()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_bad text;
  v_system boolean;
BEGIN
  IF public.rbp_writer_is_platform() THEN
    RETURN NEW;
  END IF;

  IF TG_TABLE_NAME = 'role_grants' THEN
    SELECT pg.is_system INTO v_system FROM public.permission_groups pg
    WHERE pg.tenant_id = NEW.tenant_id AND pg.id = NEW.granted_group_id AND (pg.is_system OR pg.kind = 'dynamic');
    IF v_system IS NOT NULL THEN
      v_bad := public.rbp_system_group_violation(NEW.tenant_id, NEW.role_id, NEW.target_population::text);
    END IF;
  ELSE -- role_permissions: the new key, against each live grant of the role to a dynamic or the system group
    SELECT NEW.permission_key || ':' || NEW.action::text, pg.is_system INTO v_bad, v_system
    FROM public.role_grants rg
    JOIN public.permission_groups pg
      ON pg.tenant_id = rg.tenant_id AND pg.id = rg.granted_group_id AND pg.deleted_at IS NULL
     AND (pg.is_system OR pg.kind = 'dynamic')
    JOIN public.rbp_permission_catalog c ON c.key = NEW.permission_key AND c.action = NEW.action
    WHERE rg.tenant_id = NEW.tenant_id AND rg.role_id = NEW.role_id AND rg.deleted_at IS NULL
      AND (c.category = 'admin'
           OR (c.sensitive AND rg.target_population::text NOT IN ('self', 'direct_reports', 'all_reports')))
    ORDER BY pg.is_system DESC LIMIT 1;
  END IF;

  IF v_bad IS NOT NULL AND v_system THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'rbp.system_group', DETAIL = v_bad;
  ELSIF v_bad IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'rbp.dynamic_group', DETAIL = v_bad;
  END IF;
  RETURN NEW;
END;
$$;

-- ── Safeguard 3 ───────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.rbp_admin_holder_count(p_tenant_id uuid)
RETURNS integer
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT count(*)::integer FROM (
    SELECT gm.user_id
    FROM public.group_members gm
    JOIN public.users u
      ON u.tenant_id = gm.tenant_id AND u.id = gm.user_id
     AND u.status = 'ACTIVE' AND u.deleted_at IS NULL AND NOT u.is_anonymized
    -- D63: through a static group or «Todos los empleados», never a dynamic group.
    JOIN public.permission_groups pg
      ON pg.tenant_id = gm.tenant_id AND pg.id = gm.group_id AND pg.deleted_at IS NULL
     AND (pg.kind = 'static' OR pg.is_system)
    JOIN public.role_grants rg
      ON rg.tenant_id = gm.tenant_id AND rg.granted_group_id = gm.group_id AND rg.deleted_at IS NULL
    JOIN public.permission_roles pr
      ON pr.tenant_id = rg.tenant_id AND pr.id = rg.role_id AND pr.deleted_at IS NULL
    JOIN public.role_permissions rp
      ON rp.tenant_id = rg.tenant_id AND rp.role_id = rg.role_id AND rp.deleted_at IS NULL
    WHERE gm.tenant_id = p_tenant_id AND gm.deleted_at IS NULL
      AND (rp.permission_key, rp.action) IN (
        ('admin_center.access', 'view'::public.rbp_action),
        ('admin.manage_roles', 'edit'::public.rbp_action),
        ('admin.manage_tenant', 'edit'::public.rbp_action))
    GROUP BY gm.user_id
    HAVING count(DISTINCT rp.permission_key) = 3
  ) holders;
$$;

-- ── Safeguard 7 ───────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.rbp_guard_deactivate_in_use()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_is_role boolean := TG_TABLE_NAME = 'permission_roles';
BEGIN
  IF NOT (OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL) OR public.rbp_writer_is_platform() THEN
    RETURN NEW;
  END IF;

  IF NOT v_is_role THEN
    -- Its own statement: permission_roles has no is_system.
    IF OLD.is_system THEN
      RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'rbp.system_group_frozen';
    END IF;
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.role_grants rg
    WHERE rg.tenant_id = OLD.tenant_id AND rg.deleted_at IS NULL
      AND CASE WHEN v_is_role THEN rg.role_id = OLD.id
                ELSE OLD.id IN (rg.granted_group_id, rg.target_group_id) END)
  THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'rbp.in_use.grant';
  END IF;

  -- The definitions whose live steps or participants name it.
  IF EXISTS (
    SELECT 1
    FROM public.workflow_definitions d
    WHERE d.tenant_id = OLD.tenant_id
      AND EXISTS (
        SELECT 1 FROM public.workflow_steps s
        WHERE s.tenant_id = d.tenant_id AND s.definition_id = d.id AND s.deleted_at IS NULL
          AND (CASE WHEN v_is_role THEN s.role_id = OLD.id ELSE s.group_id = OLD.id END
               OR EXISTS (
                 SELECT 1 FROM public.workflow_step_participants p
                 WHERE p.tenant_id = s.tenant_id AND p.step_id = s.id AND p.deleted_at IS NULL
                   AND CASE WHEN v_is_role THEN p.role_id = OLD.id ELSE p.group_id = OLD.id END)))
      AND EXISTS (
        SELECT 1 FROM public.workflow_requests r
        WHERE r.tenant_id = d.tenant_id AND r.definition_id = d.id AND r.status IN ('pending', 'sent_back')))
  THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'rbp.in_use.request';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.workflow_definitions d
    WHERE d.tenant_id = OLD.tenant_id AND d.deleted_at IS NULL AND d.status IN ('draft', 'published')
      AND EXISTS (
        SELECT 1 FROM public.workflow_steps s
        WHERE s.tenant_id = d.tenant_id AND s.definition_id = d.id AND s.deleted_at IS NULL
          AND (CASE WHEN v_is_role THEN s.role_id = OLD.id ELSE s.group_id = OLD.id END
               OR EXISTS (
                 SELECT 1 FROM public.workflow_step_participants p
                 WHERE p.tenant_id = s.tenant_id AND p.step_id = s.id AND p.deleted_at IS NULL
                   AND CASE WHEN v_is_role THEN p.role_id = OLD.id ELSE p.group_id = OLD.id END))))
  THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'rbp.in_use.workflow';
  END IF;

  RETURN NEW;
END;
$$;

-- ── group_members: «Gestionar grupos» reads the members it manages ─────
DROP POLICY group_members_select ON public.group_members;
CREATE POLICY group_members_select ON public.group_members
  FOR SELECT USING (
    tenant_id = (SELECT public.requesting_tenant_id())
    AND (user_id = (SELECT public.current_app_user_id())
         OR (SELECT public.rbp_has_permission('admin.manage_roles', 'edit'))
         OR (SELECT public.rbp_has_permission('admin.manage_permission_groups', 'edit'))));

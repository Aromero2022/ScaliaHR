-- D63, Phase 11 PR 2a, safeguard 1: nobody grants what they do not hold,
-- for more people than they hold it for (G2).
--
-- Three writes hand something out, and each is checked before it is
-- written, for every (key, action) it hands out:
--   - a permission added to a role: the writer holds it, and for each live
--     grant of the role, with a population that covers the grant's;
--   - a grant created: the writer holds each live permission of the role with
--     a population that covers the new grant's;
--   - a member added to a group: the same, for each live grant of the group.
-- Handing out an is_admin_role role (a grant of one, or a member of a group
-- granted one) also needs the writer to pass is_tenant_admin(). Nothing is
-- handed out to, or through, a deactivated role or group.
--
-- Coverage: «all» covers everything; «all_reports» covers itself and
-- «direct_reports»; any other population covers only itself. (PR 2b adds the
-- group population, covered by «all» only.) A field key held as NULL (every
-- field) covers any field key; otherwise the field keys must match.
--
-- «Copiar rol» is one transaction of these inserts, so one refusal refuses
-- the whole copy. The platform's sessions are exempt (rbp_writer_is_platform,
-- 20261207000800): the sign-up seed and the break-glass. Every other session
-- needs a person in its claims. The functions are SECURITY DEFINER because
-- they count across RLS; search_path is empty and nobody may execute them
-- (a trigger needs no EXECUTE).
--
-- A refusal is P0001 with a message the Server Actions translate:
-- rbp.not_held (DETAIL: the pair), rbp.admin_role_needs_admin, rbp.no_writer,
-- rbp.deactivated.

CREATE FUNCTION public.rbp_population_covers(p_held text, p_handed text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT p_held = 'all'
      OR p_held = p_handed
      OR (p_held = 'all_reports' AND p_handed = 'direct_reports');
$$;

REVOKE ALL ON FUNCTION public.rbp_population_covers(text, text) FROM PUBLIC, anon, authenticated, service_role, prisma_app;

-- Does the person hold (key, action, field) through live rows, with a
-- population that covers p_population (NULL: any population)?
CREATE FUNCTION public.rbp_person_holds(
  p_tenant_id uuid, p_user_id uuid, p_key text, p_action public.rbp_action, p_field_key text, p_population text)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.group_members gm
    JOIN public.permission_groups pg
      ON pg.tenant_id = gm.tenant_id AND pg.id = gm.group_id AND pg.deleted_at IS NULL
    JOIN public.role_grants rg
      ON rg.tenant_id = gm.tenant_id AND rg.granted_group_id = gm.group_id AND rg.deleted_at IS NULL
    JOIN public.permission_roles pr
      ON pr.tenant_id = rg.tenant_id AND pr.id = rg.role_id AND pr.deleted_at IS NULL
    JOIN public.role_permissions rp
      ON rp.tenant_id = rg.tenant_id AND rp.role_id = rg.role_id AND rp.deleted_at IS NULL
    WHERE gm.tenant_id = p_tenant_id AND gm.user_id = p_user_id AND gm.deleted_at IS NULL
      AND rp.permission_key = p_key AND rp.action = p_action
      AND (rp.field_key IS NULL OR rp.field_key IS NOT DISTINCT FROM p_field_key)
      AND (p_population IS NULL OR public.rbp_population_covers(rg.target_population::text, p_population))
  );
$$;

REVOKE ALL ON FUNCTION public.rbp_person_holds(uuid, uuid, text, public.rbp_action, text, text)
  FROM PUBLIC, anon, authenticated, service_role, prisma_app;

CREATE FUNCTION public.rbp_guard_grant_what_you_hold()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_writer uuid;
  v_role_ids uuid[];
  v_missing text;
BEGIN
  IF public.rbp_writer_is_platform() THEN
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
                  WHERE pg.tenant_id = NEW.tenant_id AND pg.id = NEW.granted_group_id AND pg.deleted_at IS NOT NULL) THEN
      RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'rbp.deactivated';
    END IF;
    v_role_ids := ARRAY[NEW.role_id];
    SELECT rp.permission_key || ':' || rp.action::text INTO v_missing
    FROM public.role_permissions rp
    WHERE rp.tenant_id = NEW.tenant_id AND rp.role_id = NEW.role_id AND rp.deleted_at IS NULL
      AND NOT public.rbp_person_holds(NEW.tenant_id, v_writer, rp.permission_key, rp.action, rp.field_key,
                                      NEW.target_population::text)
    ORDER BY 1 LIMIT 1;
  ELSE -- group_members
    IF EXISTS (SELECT 1 FROM public.permission_groups pg
               WHERE pg.tenant_id = NEW.tenant_id AND pg.id = NEW.group_id AND pg.deleted_at IS NOT NULL) THEN
      RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'rbp.deactivated';
    END IF;
    SELECT array_agg(rg.role_id) INTO v_role_ids
    FROM public.role_grants rg
    JOIN public.permission_roles pr ON pr.tenant_id = rg.tenant_id AND pr.id = rg.role_id AND pr.deleted_at IS NULL
    WHERE rg.tenant_id = NEW.tenant_id AND rg.granted_group_id = NEW.group_id AND rg.deleted_at IS NULL;
    SELECT rp.permission_key || ':' || rp.action::text INTO v_missing
    FROM public.role_grants rg
    JOIN public.permission_roles pr ON pr.tenant_id = rg.tenant_id AND pr.id = rg.role_id AND pr.deleted_at IS NULL
    JOIN public.role_permissions rp ON rp.tenant_id = rg.tenant_id AND rp.role_id = rg.role_id AND rp.deleted_at IS NULL
    WHERE rg.tenant_id = NEW.tenant_id AND rg.granted_group_id = NEW.group_id AND rg.deleted_at IS NULL
      AND NOT public.rbp_person_holds(NEW.tenant_id, v_writer, rp.permission_key, rp.action, rp.field_key,
                                      rg.target_population::text)
    ORDER BY 1 LIMIT 1;
  END IF;

  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'rbp.not_held', DETAIL = v_missing;
  END IF;
  IF EXISTS (SELECT 1 FROM public.permission_roles pr
             WHERE pr.tenant_id = NEW.tenant_id AND pr.id = ANY (v_role_ids) AND pr.is_admin_role)
     AND NOT public.is_tenant_admin() THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'rbp.admin_role_needs_admin';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.rbp_guard_grant_what_you_hold() FROM PUBLIC, anon, authenticated, service_role, prisma_app;

CREATE TRIGGER role_permissions_guard_held BEFORE INSERT ON public.role_permissions
  FOR EACH ROW EXECUTE FUNCTION public.rbp_guard_grant_what_you_hold();
CREATE TRIGGER role_grants_guard_held BEFORE INSERT ON public.role_grants
  FOR EACH ROW EXECUTE FUNCTION public.rbp_guard_grant_what_you_hold();
CREATE TRIGGER group_members_guard_held BEFORE INSERT ON public.group_members
  FOR EACH ROW EXECUTE FUNCTION public.rbp_guard_grant_what_you_hold();

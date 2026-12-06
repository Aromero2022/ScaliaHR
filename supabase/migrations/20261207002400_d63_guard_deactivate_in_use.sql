-- D63, Phase 11 PR 2a, safeguard 7: a role or group in use is not deactivated.
--
-- Deactivating (deleted_at from NULL to a time, the only soft delete) is
-- refused while any of these names it:
--   - a live grant: a role as role_id, a group as granted_group_id (PR 2b adds
--     target_group_id);
--   - a live step or participant of a workflow definition that is a live
--     draft or published, or that has an open request (pending or sent_back,
--     D59), whatever its status: the request still resolves its steps;
-- and «Todos los empleados» (is_system) is never deactivated. Resolution
-- filters deleted_at too (20261207000300), so a missed case fails closed with
-- D59's «sin aprobador».
--
-- Checked before the write; the platform's sessions are exempt, as for
-- safeguards 1 and 2 (the break-glass). A refusal is P0001 with
-- rbp.in_use.grant, rbp.in_use.workflow, rbp.in_use.request or
-- rbp.system_group_frozen.

CREATE FUNCTION public.rbp_guard_deactivate_in_use()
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
      AND CASE WHEN v_is_role THEN rg.role_id = OLD.id ELSE rg.granted_group_id = OLD.id END)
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

REVOKE ALL ON FUNCTION public.rbp_guard_deactivate_in_use() FROM PUBLIC, anon, authenticated, service_role, prisma_app;

CREATE TRIGGER permission_roles_guard_in_use BEFORE UPDATE OF deleted_at ON public.permission_roles
  FOR EACH ROW EXECUTE FUNCTION public.rbp_guard_deactivate_in_use();
CREATE TRIGGER permission_groups_guard_in_use BEFORE UPDATE OF deleted_at ON public.permission_groups
  FOR EACH ROW EXECUTE FUNCTION public.rbp_guard_deactivate_in_use();

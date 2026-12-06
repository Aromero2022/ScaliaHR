-- D63, Phase 11 PR 2a: a deactivated role or group stops counting.
--
-- Every direct reader of the RBP tables filters deleted_at IS NULL on each
-- of them and joins permission_roles and permission_groups to do it, so a
-- deactivated role or group stops granting even though its grants,
-- permissions and members are untouched: is_tenant_admin, rbp_user_ids,
-- rbp_has_permission, rbp_context, workflow_resolve_assignees and
-- workflow_publish (the six of D63), and the membership subselect of the
-- role_grants SELECT policy. rbp_holds_admin_permission, the seventh, changes
-- with the catalog (20261207001000). Safeguard 7 refuses deactivating a role
-- or group in use; this filter is the second line, for a deactivation written
-- by a migration or by the platform.
--
-- The SELECT policies do not hide deleted rows themselves: a soft delete is
-- an UPDATE … RETURNING, whose new row is checked against SELECT, and the
-- pages filter what they show. CREATE OR REPLACE keeps each function's
-- grants; they are restated at the end.

CREATE OR REPLACE FUNCTION public.is_tenant_admin()
 RETURNS boolean
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
BEGIN
  RETURN EXISTS (
    SELECT 1
    FROM public.role_grants rg
    JOIN public.permission_roles pr ON pr.id = rg.role_id AND pr.tenant_id = rg.tenant_id AND pr.deleted_at IS NULL
    JOIN public.permission_groups pg ON pg.id = rg.granted_group_id AND pg.tenant_id = rg.tenant_id AND pg.deleted_at IS NULL
    JOIN public.group_members gm ON gm.group_id = rg.granted_group_id AND gm.tenant_id = rg.tenant_id AND gm.deleted_at IS NULL
    WHERE pr.is_admin_role = true
      AND rg.deleted_at IS NULL
      AND rg.tenant_id = public.requesting_tenant_id()
      AND gm.user_id = public.current_app_user_id()
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.rbp_user_ids(p_tenant_id uuid, p_user_id uuid, p_permission_key text, p_action rbp_action)
 RETURNS SETOF uuid
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  SELECT p.id
  FROM (
    SELECT DISTINCT rg.target_population::text AS population
    FROM public.group_members gm
    JOIN public.permission_groups pg ON pg.id = gm.group_id AND pg.tenant_id = gm.tenant_id AND pg.deleted_at IS NULL
    JOIN public.role_grants rg ON rg.granted_group_id = gm.group_id AND rg.tenant_id = gm.tenant_id AND rg.deleted_at IS NULL
    JOIN public.permission_roles pr ON pr.id = rg.role_id AND pr.tenant_id = rg.tenant_id AND pr.deleted_at IS NULL
    JOIN public.role_permissions rp ON rp.role_id = rg.role_id AND rp.tenant_id = rg.tenant_id AND rp.deleted_at IS NULL
    WHERE gm.tenant_id = p_tenant_id AND gm.user_id = p_user_id AND gm.deleted_at IS NULL
      AND rp.permission_key = p_permission_key AND rp.action = p_action
      AND public.rbp_module_active(p_tenant_id, p_permission_key)
  ) g
  CROSS JOIN LATERAL public.rbp_population_user_ids(p_tenant_id, p_user_id, g.population) AS p(id);
$function$;

CREATE OR REPLACE FUNCTION public.rbp_has_permission(p_permission_key text, p_action rbp_action DEFAULT 'view'::rbp_action)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  SELECT public.rbp_module_active(public.requesting_tenant_id(), p_permission_key)
    AND EXISTS (
      SELECT 1
      FROM public.group_members gm
      JOIN public.permission_groups pg ON pg.id = gm.group_id AND pg.tenant_id = gm.tenant_id AND pg.deleted_at IS NULL
      JOIN public.role_grants rg ON rg.granted_group_id = gm.group_id AND rg.tenant_id = gm.tenant_id AND rg.deleted_at IS NULL
      JOIN public.permission_roles pr ON pr.id = rg.role_id AND pr.tenant_id = rg.tenant_id AND pr.deleted_at IS NULL
      JOIN public.role_permissions rp ON rp.role_id = rg.role_id AND rp.tenant_id = rg.tenant_id AND rp.deleted_at IS NULL
      WHERE gm.tenant_id = public.requesting_tenant_id()
        AND gm.user_id = public.current_app_user_id()
        AND gm.deleted_at IS NULL
        AND rp.permission_key = p_permission_key AND rp.action = p_action
    );
$function$;

CREATE OR REPLACE FUNCTION public.rbp_context(p_tenant_id uuid, p_user_id uuid)
 RETURNS jsonb
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  WITH my_grants AS (
    SELECT rg.role_id, rg.target_population::text AS target_population
    FROM public.role_grants rg
    JOIN public.permission_roles pr ON pr.id = rg.role_id AND pr.tenant_id = rg.tenant_id AND pr.deleted_at IS NULL
    JOIN public.permission_groups pg ON pg.id = rg.granted_group_id AND pg.tenant_id = rg.tenant_id AND pg.deleted_at IS NULL
    JOIN public.group_members gm ON gm.group_id = rg.granted_group_id AND gm.tenant_id = rg.tenant_id AND gm.deleted_at IS NULL
    WHERE gm.user_id = p_user_id AND rg.tenant_id = p_tenant_id AND rg.deleted_at IS NULL
  )
  SELECT jsonb_build_object(
    'tenant', (SELECT to_jsonb(t) FROM public.tenants t WHERE t.id = p_tenant_id),
    'grants', coalesce((SELECT jsonb_agg(jsonb_build_object('role_id', g.role_id, 'target_population', g.target_population)) FROM my_grants g), '[]'::jsonb),
    'permissions', coalesce((
      SELECT jsonb_agg(jsonb_build_object('role_id', rp.role_id, 'permission_key', rp.permission_key, 'action', rp.action::text, 'field_key', rp.field_key))
      FROM public.role_permissions rp
      WHERE rp.tenant_id = p_tenant_id AND rp.deleted_at IS NULL AND rp.role_id IN (SELECT role_id FROM my_grants)
    ), '[]'::jsonb)
  );
$function$;

CREATE OR REPLACE FUNCTION public.workflow_resolve_assignees(p_tenant_id uuid, p_type workflow_assignee_type, p_role_id uuid, p_group_id uuid, p_user_id uuid, p_subject_id uuid)
 RETURNS SETOF uuid
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  SELECT DISTINCT c.id
  FROM (
    SELECT public.workflow_current_manager(p_tenant_id, p_subject_id) AS id
    WHERE p_type = 'direct_manager'
    UNION ALL
    SELECT public.workflow_current_manager(p_tenant_id, public.workflow_current_manager(p_tenant_id, p_subject_id))
    WHERE p_type = 'second_manager'
    UNION ALL
    SELECT gm.user_id
    FROM public.role_grants rg
    JOIN public.permission_roles pr ON pr.tenant_id = rg.tenant_id AND pr.id = rg.role_id AND pr.deleted_at IS NULL
    JOIN public.permission_groups pg ON pg.tenant_id = rg.tenant_id AND pg.id = rg.granted_group_id AND pg.deleted_at IS NULL
    JOIN public.group_members gm ON gm.tenant_id = rg.tenant_id AND gm.group_id = rg.granted_group_id AND gm.deleted_at IS NULL
    WHERE p_type = 'rbp_role' AND rg.tenant_id = p_tenant_id AND rg.role_id = p_role_id AND rg.deleted_at IS NULL
      AND public.rbp_target_in_population(p_tenant_id, gm.user_id, p_subject_id, rg.target_population::text)
    UNION ALL
    SELECT gm.user_id FROM public.group_members gm
    JOIN public.permission_groups pg ON pg.tenant_id = gm.tenant_id AND pg.id = gm.group_id AND pg.deleted_at IS NULL
    WHERE p_type = 'dynamic_group' AND gm.tenant_id = p_tenant_id AND gm.group_id = p_group_id AND gm.deleted_at IS NULL
    UNION ALL
    SELECT p_user_id WHERE p_type = 'person'
  ) c
  WHERE c.id IS NOT NULL AND c.id <> p_subject_id
    AND public.workflow_user_can_act(p_tenant_id, c.id);
$function$;

CREATE OR REPLACE FUNCTION public.workflow_publish(p_definition_id uuid, p_expected_updated_at timestamp with time zone)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_session  record;
  v_code     text;
  v_draft    public.workflow_definitions;
  v_retired  integer;
  v_steps    integer;
BEGIN
  SELECT * INTO v_session FROM public.workflow_session();
  IF NOT public.rbp_has_permission('admin.manage_config', 'edit') THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'workflow.not_allowed';
  END IF;

  -- Missing and another tenant's give the same answer (D21).
  SELECT d.code INTO v_code FROM public.workflow_definitions d
  WHERE d.tenant_id = v_session.tenant_id AND d.id = p_definition_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'workflow.not_draft';
  END IF;

  PERFORM 1 FROM public.workflow_definitions d
  WHERE d.tenant_id = v_session.tenant_id AND d.code = v_code
  ORDER BY d.version
  FOR UPDATE;

  SELECT * INTO v_draft FROM public.workflow_definitions d
  WHERE d.tenant_id = v_session.tenant_id AND d.id = p_definition_id;
  IF v_draft.status <> 'draft' OR v_draft.deleted_at IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'workflow.not_draft';
  END IF;
  IF v_draft.updated_at IS DISTINCT FROM p_expected_updated_at THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'workflow.draft_changed';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.workflow_definitions d
    WHERE d.tenant_id = v_session.tenant_id AND d.code = v_code
      AND d.status IN ('published', 'retired') AND d.version >= v_draft.version)
  THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'workflow.stale_version';
  END IF;

  SELECT count(*) INTO v_steps FROM public.workflow_steps s
  WHERE s.tenant_id = v_session.tenant_id AND s.definition_id = v_draft.id AND s.deleted_at IS NULL;
  IF v_steps = 0 THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'workflow.empty_definition';
  END IF;

  IF EXISTS (
       -- A person named as approver or as participant who cannot act.
       SELECT 1 FROM public.workflow_steps s
       WHERE s.tenant_id = v_session.tenant_id AND s.definition_id = v_draft.id AND s.deleted_at IS NULL
         AND s.assignee_type = 'person' AND NOT public.workflow_user_can_act(s.tenant_id, s.user_id)
       UNION ALL
       SELECT 1 FROM public.workflow_step_participants p
       JOIN public.workflow_steps s ON s.tenant_id = p.tenant_id AND s.id = p.step_id
       WHERE s.tenant_id = v_session.tenant_id AND s.definition_id = v_draft.id AND s.deleted_at IS NULL
         AND p.deleted_at IS NULL AND p.assignee_type = 'person'
         AND NOT public.workflow_user_can_act(p.tenant_id, p.user_id)
       UNION ALL
       -- An approver role whose grants reach nobody able to act (workflow_resolve_assignees' path).
       SELECT 1 FROM public.workflow_steps s
       WHERE s.tenant_id = v_session.tenant_id AND s.definition_id = v_draft.id AND s.deleted_at IS NULL
         AND s.assignee_type = 'rbp_role'
         AND NOT EXISTS (
           SELECT 1 FROM public.role_grants rg
           JOIN public.permission_roles pr ON pr.tenant_id = rg.tenant_id AND pr.id = rg.role_id AND pr.deleted_at IS NULL
           JOIN public.permission_groups pg ON pg.tenant_id = rg.tenant_id AND pg.id = rg.granted_group_id AND pg.deleted_at IS NULL
           JOIN public.group_members gm ON gm.tenant_id = rg.tenant_id AND gm.group_id = rg.granted_group_id AND gm.deleted_at IS NULL
           WHERE rg.tenant_id = s.tenant_id AND rg.role_id = s.role_id AND rg.deleted_at IS NULL
             AND public.workflow_user_can_act(gm.tenant_id, gm.user_id))
       UNION ALL
       -- An approver group with nobody able to act.
       SELECT 1 FROM public.workflow_steps s
       WHERE s.tenant_id = v_session.tenant_id AND s.definition_id = v_draft.id AND s.deleted_at IS NULL
         AND s.assignee_type = 'dynamic_group'
         AND NOT EXISTS (
           SELECT 1 FROM public.group_members gm
           JOIN public.permission_groups pg ON pg.tenant_id = gm.tenant_id AND pg.id = gm.group_id AND pg.deleted_at IS NULL
           WHERE gm.tenant_id = s.tenant_id AND gm.group_id = s.group_id AND gm.deleted_at IS NULL
             AND public.workflow_user_can_act(gm.tenant_id, gm.user_id)))
  THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'workflow.invalid_assignee';
  END IF;

  -- Retire first: one published version per code (workflow_definitions_one_published_key).
  UPDATE public.workflow_definitions d SET status = 'retired', retired_at = now()
  WHERE d.tenant_id = v_session.tenant_id AND d.code = v_code AND d.status = 'published'
  RETURNING d.version INTO v_retired;
  UPDATE public.workflow_definitions d SET status = 'published', published_at = now()
  WHERE d.tenant_id = v_session.tenant_id AND d.id = v_draft.id;

  PERFORM public.write_audit_log(
    v_session.tenant_id, v_session.actor_id, 'WORKFLOW_PUBLISHED', 'workflow_definition', v_draft.id::text,
    jsonb_build_object('code', v_code, 'version', v_draft.version, 'retired_version', v_retired, 'steps', v_steps));
  RETURN v_draft.version;
END;
$function$;

-- The D47 SELECT policy on role_grants: its membership subselect counts live
-- memberships only.
DROP POLICY role_grants_select ON public.role_grants;
CREATE POLICY role_grants_select ON public.role_grants FOR SELECT
  USING (
    tenant_id = (SELECT public.requesting_tenant_id())
    AND (
      granted_group_id IN (
        SELECT gm.group_id FROM public.group_members gm
        WHERE gm.tenant_id = (SELECT public.requesting_tenant_id())
          AND gm.user_id = (SELECT public.current_app_user_id())
          AND gm.deleted_at IS NULL
      )
      OR (SELECT public.rbp_has_permission('admin.manage_roles', 'edit'::public.rbp_action))
    )
  );

-- Grants as before (CREATE OR REPLACE keeps them; restated so this file says who runs what).
REVOKE ALL ON FUNCTION public.is_tenant_admin() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_tenant_admin() TO authenticated, service_role, prisma_app;
REVOKE ALL ON FUNCTION public.rbp_user_ids(uuid, uuid, text, public.rbp_action) FROM PUBLIC, anon, authenticated, service_role, prisma_app;
REVOKE ALL ON FUNCTION public.rbp_has_permission(text, public.rbp_action) FROM PUBLIC, anon, service_role, prisma_app;
GRANT EXECUTE ON FUNCTION public.rbp_has_permission(text, public.rbp_action) TO authenticated;
REVOKE ALL ON FUNCTION public.rbp_context(uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.rbp_context(uuid, uuid) TO prisma_app;
REVOKE ALL ON FUNCTION public.workflow_resolve_assignees(uuid, public.workflow_assignee_type, uuid, uuid, uuid, uuid)
  FROM PUBLIC, anon, authenticated, service_role, prisma_app;

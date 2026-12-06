-- D63, Phase 11 PR 2b: the population «Un grupo» in the evaluation.
--
-- rbp_population_user_ids and rbp_target_in_population learn the population
-- group and take the grant's target_group_id; the versions without it are
-- dropped in this migration (otherwise they would linger and answer «nobody»
-- for the new population), and EXECUTE is set again as it was: only the owner
-- for the walk down, the owner and prisma_app (can()) for the walk up.
-- A group's members are its live members of a live group; a deactivated
-- target group is an empty population, never everyone.
--
-- Their callers pass the target group: rbp_user_ids (and through it
-- rbp_visible_user_ids and every policy that reads it), workflow_resolve_
-- assignees, rbp_context (each grant carries target_group_id, which can()
-- reads), and safeguard 1's coverage: a group target is covered by «all»
-- only, never by another group, even the same one.

CREATE OR REPLACE FUNCTION public.rbp_population_covers(p_held text, p_handed text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT p_held = 'all'
      OR (p_held = p_handed AND p_handed <> 'group')
      OR (p_held = 'all_reports' AND p_handed = 'direct_reports');
$$;

CREATE FUNCTION public.rbp_population_user_ids(
  p_tenant_id uuid, p_user_id uuid, p_population text, p_target_group_id uuid)
 RETURNS SETOF uuid
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  SELECT u.id FROM public.users u
  WHERE p_population = 'all' AND u.tenant_id = p_tenant_id
  UNION
  SELECT u.id FROM public.users u
  WHERE p_population = 'self' AND u.tenant_id = p_tenant_id AND u.id = p_user_id
  UNION
  -- The manager of the current job record, as can() reads it.
  SELECT j.user_id FROM public.ec_job_information j
  WHERE p_population = 'direct_reports' AND j.tenant_id = p_tenant_id
    AND j.end_date IS NULL AND j.manager_id = p_user_id
  UNION
  SELECT t.id FROM public.users a
  JOIN public.users t ON t.tenant_id = a.tenant_id AND t.department_id = a.department_id
  WHERE p_population = 'same_department' AND a.tenant_id = p_tenant_id
    AND a.id = p_user_id AND a.department_id IS NOT NULL
  UNION
  -- D63: every level below, walking down, at most 20, never the person.
  SELECT line.id FROM (
    WITH RECURSIVE line(id, depth) AS (
      SELECT j.user_id, 1 FROM public.ec_job_information j
      WHERE p_population = 'all_reports' AND j.tenant_id = p_tenant_id
        AND j.end_date IS NULL AND j.manager_id = p_user_id
      UNION
      SELECT j.user_id, line.depth + 1 FROM line
      JOIN public.ec_job_information j
        ON j.tenant_id = p_tenant_id AND j.end_date IS NULL AND j.manager_id = line.id
      WHERE line.depth < 20 AND line.id <> p_user_id
    )
    SELECT line.id FROM line
  ) line
  WHERE line.id <> p_user_id
  UNION
  -- D63: the live members of a live target group; a deactivated one is nobody.
  SELECT gm.user_id FROM public.group_members gm
  JOIN public.permission_groups pg
    ON pg.tenant_id = gm.tenant_id AND pg.id = gm.group_id AND pg.deleted_at IS NULL
  WHERE p_population = 'group' AND gm.tenant_id = p_tenant_id
    AND gm.group_id = p_target_group_id AND gm.deleted_at IS NULL;
$function$;

CREATE FUNCTION public.rbp_target_in_population(
  p_tenant_id uuid, p_user_id uuid, p_target uuid, p_population text, p_target_group_id uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  SELECT CASE
    -- D63: walk up from the target, at most 20 levels; the person is never in their own line.
    WHEN p_population = 'all_reports' THEN p_target <> p_user_id AND EXISTS (
      WITH RECURSIVE up(id, depth) AS (
        SELECT j.manager_id, 1 FROM public.ec_job_information j
        WHERE j.tenant_id = p_tenant_id AND j.end_date IS NULL AND j.user_id = p_target
          AND j.manager_id IS NOT NULL
        UNION ALL
        SELECT j.manager_id, up.depth + 1 FROM up
        JOIN public.ec_job_information j
          ON j.tenant_id = p_tenant_id AND j.end_date IS NULL AND j.user_id = up.id
        WHERE up.depth < 20 AND up.id <> p_user_id AND j.manager_id IS NOT NULL
      )
      SELECT 1 FROM up WHERE up.id = p_user_id)
    -- D63: one row to look at, not the whole group.
    WHEN p_population = 'group' THEN EXISTS (
      SELECT 1 FROM public.group_members gm
      JOIN public.permission_groups pg
        ON pg.tenant_id = gm.tenant_id AND pg.id = gm.group_id AND pg.deleted_at IS NULL
      WHERE gm.tenant_id = p_tenant_id AND gm.group_id = p_target_group_id
        AND gm.user_id = p_target AND gm.deleted_at IS NULL)
    ELSE EXISTS (
      SELECT 1 FROM public.rbp_population_user_ids(p_tenant_id, p_user_id, p_population, NULL) AS p(id)
      WHERE p.id = p_target)
  END;
$function$;

REVOKE ALL ON FUNCTION public.rbp_population_user_ids(uuid, uuid, text, uuid)
  FROM PUBLIC, anon, authenticated, service_role, prisma_app;
REVOKE ALL ON FUNCTION public.rbp_target_in_population(uuid, uuid, uuid, text, uuid)
  FROM PUBLIC, anon, authenticated, service_role, prisma_app;
GRANT EXECUTE ON FUNCTION public.rbp_target_in_population(uuid, uuid, uuid, text, uuid) TO prisma_app;

CREATE OR REPLACE FUNCTION public.rbp_user_ids(p_tenant_id uuid, p_user_id uuid, p_permission_key text, p_action public.rbp_action)
 RETURNS SETOF uuid
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  SELECT p.id
  FROM (
    SELECT DISTINCT rg.target_population::text AS population, rg.target_group_id
    FROM public.group_members gm
    JOIN public.permission_groups pg ON pg.id = gm.group_id AND pg.tenant_id = gm.tenant_id AND pg.deleted_at IS NULL
    JOIN public.role_grants rg ON rg.granted_group_id = gm.group_id AND rg.tenant_id = gm.tenant_id AND rg.deleted_at IS NULL
    JOIN public.permission_roles pr ON pr.id = rg.role_id AND pr.tenant_id = rg.tenant_id AND pr.deleted_at IS NULL
    JOIN public.role_permissions rp ON rp.role_id = rg.role_id AND rp.tenant_id = rg.tenant_id AND rp.deleted_at IS NULL
    WHERE gm.tenant_id = p_tenant_id AND gm.user_id = p_user_id AND gm.deleted_at IS NULL
      AND rp.permission_key = p_permission_key AND rp.action = p_action
      AND public.rbp_module_active(p_tenant_id, p_permission_key)
  ) g
  CROSS JOIN LATERAL public.rbp_population_user_ids(p_tenant_id, p_user_id, g.population, g.target_group_id) AS p(id);
$function$;

CREATE OR REPLACE FUNCTION public.workflow_resolve_assignees(p_tenant_id uuid, p_type public.workflow_assignee_type, p_role_id uuid, p_group_id uuid, p_user_id uuid, p_subject_id uuid)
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
      AND public.rbp_target_in_population(p_tenant_id, gm.user_id, p_subject_id, rg.target_population::text, rg.target_group_id)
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

CREATE OR REPLACE FUNCTION public.rbp_context(p_tenant_id uuid, p_user_id uuid)
 RETURNS jsonb
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  WITH my_grants AS (
    SELECT rg.role_id, rg.target_population::text AS target_population, rg.target_group_id
    FROM public.role_grants rg
    JOIN public.permission_roles pr ON pr.id = rg.role_id AND pr.tenant_id = rg.tenant_id AND pr.deleted_at IS NULL
    JOIN public.permission_groups pg ON pg.id = rg.granted_group_id AND pg.tenant_id = rg.tenant_id AND pg.deleted_at IS NULL
    JOIN public.group_members gm ON gm.group_id = rg.granted_group_id AND gm.tenant_id = rg.tenant_id AND gm.deleted_at IS NULL
    WHERE gm.user_id = p_user_id AND rg.tenant_id = p_tenant_id AND rg.deleted_at IS NULL
  )
  SELECT jsonb_build_object(
    'tenant', (SELECT to_jsonb(t) FROM public.tenants t WHERE t.id = p_tenant_id),
    'grants', coalesce((SELECT jsonb_agg(jsonb_build_object('role_id', g.role_id, 'target_population', g.target_population,
                                                            'target_group_id', g.target_group_id)) FROM my_grants g), '[]'::jsonb),
    'permissions', coalesce((
      SELECT jsonb_agg(jsonb_build_object('role_id', rp.role_id, 'permission_key', rp.permission_key, 'action', rp.action::text, 'field_key', rp.field_key))
      FROM public.role_permissions rp
      WHERE rp.tenant_id = p_tenant_id AND rp.deleted_at IS NULL AND rp.role_id IN (SELECT role_id FROM my_grants)
    ), '[]'::jsonb)
  );
$function$;

DROP FUNCTION public.rbp_target_in_population(uuid, uuid, uuid, text);
DROP FUNCTION public.rbp_population_user_ids(uuid, uuid, text);

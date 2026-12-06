-- D63, Phase 11 PR 2a: «Todos los reportes» (all_reports) in the evaluation.
--
-- The line below the granted person over the current job record's
-- manager_id (end_date IS NULL, as direct_reports and D59 read it), without
-- the person, at most 20 levels. One definition of each walk:
--   - rbp_population_user_ids expands the set walking down (rbp_user_ids, and
--     through it rbp_visible_user_ids and every RLS policy that reads it);
--   - rbp_target_in_population asks whether one person is in it walking up
--     from that person (can() with a target, workflow_resolve_assignees),
--     which reads one row per level instead of the whole line.
-- Both stop at 20 levels and never return the person themself, so a manager
-- cycle or a row where someone is their own manager ends and grants nothing
-- more than the line below. Each person has one current job record (the
-- exclusion constraint on their dates), so both walks agree.
--
-- Signatures and grants unchanged (CREATE OR REPLACE keeps them). The group
-- population and its target_group_id argument arrive with PR 2b.
--
-- The index for the walk down: (tenant_id, manager_id) over current records,
-- carrying user_id, replaces the single-column idx_ec_job_info_manager. The
-- composite FK's index idx_ec_job_information_tenant_id_manager_id_fk stays,
-- because the FK's check reads every record, not only current ones.

CREATE OR REPLACE FUNCTION public.rbp_population_user_ids(p_tenant_id uuid, p_user_id uuid, p_population text)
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
  WHERE line.id <> p_user_id;
$function$;

CREATE OR REPLACE FUNCTION public.rbp_target_in_population(p_tenant_id uuid, p_user_id uuid, p_target uuid, p_population text)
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
    ELSE EXISTS (
      SELECT 1 FROM public.rbp_population_user_ids(p_tenant_id, p_user_id, p_population) AS p(id) WHERE p.id = p_target)
  END;
$function$;

DROP INDEX public.idx_ec_job_info_manager;
CREATE INDEX idx_ec_job_info_current_manager
  ON public.ec_job_information (tenant_id, manager_id) INCLUDE (user_id)
  WHERE end_date IS NULL;

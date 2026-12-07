-- D64 (Phase 11, PR 3c): a write to a module's table is refused while the
-- module is off, even straight through PostgREST. The pages already refuse
-- (lib/tenant/module-guards.ts, can()'s module map); now the database does too.
--
-- Tables that belong to a single module, and their module:
--   pmgm  performance_goals, continuous_feedbacks
--   sdm   talent_pools, talent_pool_entries, succession_plans, succession_nominees
--   tih   skill_ontology, job_role_skills, employee_skills
--   lms   lms_tenant_map, lms_user_map
-- EC's tables are left out: EC is the base module and is never off. Shared
-- tables (users, the RBP tables, audit_logs, tenants, workflows, the outbox)
-- are not touched.
--
-- Each table gets a RESTRICTIVE policy for INSERT and one for UPDATE, for
-- authenticated (prisma_app inherits it). Reads and the data stay as they are:
-- turning the module on again lets the same writes through. There is no DELETE
-- policy for authenticated (D46), so none is added.
--
-- rbp_module_active() stays closed to authenticated (it takes any tenant id);
-- the policies call rbp_module_write_active(), which asks only about the
-- caller's own tenant (requesting_tenant_id()) and takes the module as the
-- enum, so a misspelled module fails here and not open at run time. No tenant
-- in the token means false: closed.
--
-- upsert_self_assessment() and set_manager_assessment() write employee_skills
-- as SECURITY DEFINER, so RLS does not reach them; both are callable through
-- PostgREST, so each now checks the tih module itself (module.inactive, 42501).

CREATE FUNCTION public.rbp_module_write_active(p_module public.tenant_module)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT public.rbp_module_active(public.requesting_tenant_id(), p_module::text);
$$;

COMMENT ON FUNCTION public.rbp_module_write_active(public.tenant_module) IS
  'D64 (PR 3c): whether the module is on in the caller''s tenant; used by the write policies of the modules'' tables.';

REVOKE ALL ON FUNCTION public.rbp_module_write_active(public.tenant_module) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.rbp_module_write_active(public.tenant_module) TO authenticated, prisma_app;

DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT * FROM (VALUES
      ('performance_goals', 'pmgm'),
      ('continuous_feedbacks', 'pmgm'),
      ('talent_pools', 'sdm'),
      ('talent_pool_entries', 'sdm'),
      ('succession_plans', 'sdm'),
      ('succession_nominees', 'sdm'),
      ('skill_ontology', 'tih'),
      ('job_role_skills', 'tih'),
      ('employee_skills', 'tih'),
      ('lms_tenant_map', 'lms'),
      ('lms_user_map', 'lms')
    ) AS t(tbl, module)
  LOOP
    EXECUTE format(
      'CREATE POLICY %I ON public.%I AS RESTRICTIVE FOR INSERT TO authenticated
         WITH CHECK ((SELECT public.rbp_module_write_active(%L::public.tenant_module)))',
      r.tbl || '_module_active_insert', r.tbl, r.module);
    EXECUTE format(
      'CREATE POLICY %I ON public.%I AS RESTRICTIVE FOR UPDATE TO authenticated
         USING ((SELECT public.rbp_module_write_active(%L::public.tenant_module)))
         WITH CHECK ((SELECT public.rbp_module_write_active(%L::public.tenant_module)))',
      r.tbl || '_module_active_update', r.tbl, r.module, r.module);
  END LOOP;
END;
$$;

-- The two SECURITY DEFINER writers of employee_skills: as before, plus the
-- module check right after the actor is resolved.
CREATE OR REPLACE FUNCTION public.upsert_self_assessment(p_skill_id uuid, p_level smallint)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_tenant_id uuid;
  v_user_id   uuid;
  v_old_level smallint;
BEGIN
  -- Resolve actor from JWT
  SELECT u.id, u.tenant_id INTO v_user_id, v_tenant_id
  FROM public.users u
  WHERE u.auth_uid = auth.uid()
    AND u.tenant_id = public.requesting_tenant_id()
  LIMIT 1;

  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'User not found';
  END IF;

  -- D64 (PR 3c): nothing is written while the module is off.
  IF NOT public.rbp_module_active(v_tenant_id, 'tih') THEN
    RAISE EXCEPTION 'module.inactive' USING ERRCODE = '42501';
  END IF;

  -- Validate level
  IF p_level < 1 OR p_level > 5 THEN
    RAISE EXCEPTION 'Level must be between 1 and 5';
  END IF;

  -- Capture old level for audit
  SELECT es.self_assessed_level INTO v_old_level
  FROM public.employee_skills es
  WHERE es.tenant_id = v_tenant_id
    AND es.user_id   = v_user_id
    AND es.skill_id  = p_skill_id;

  -- Upsert: only self_assessed columns, never manager columns
  INSERT INTO public.employee_skills (
    tenant_id, user_id, skill_id,
    self_assessed_level, self_assessed_at,
    created_at, updated_at
  ) VALUES (
    v_tenant_id, v_user_id, p_skill_id,
    p_level, now(),
    now(), now()
  )
  ON CONFLICT (tenant_id, user_id, skill_id) DO UPDATE SET
    self_assessed_level = EXCLUDED.self_assessed_level,
    self_assessed_at    = now(),
    updated_at          = now();

  -- Audit log
  PERFORM public.write_audit_log(
    v_tenant_id,
    v_user_id,
    'tih.self_assessment',
    'employee_skills',
    v_user_id::text || ':' || p_skill_id::text,
    jsonb_build_object('old_level', v_old_level, 'new_level', p_level)
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.set_manager_assessment(p_user_id uuid, p_skill_id uuid, p_level smallint)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_tenant_id uuid;
  v_actor_id  uuid;
  v_old_level smallint;
BEGIN
  SELECT u.id, u.tenant_id INTO v_actor_id, v_tenant_id
  FROM public.users u
  WHERE u.auth_uid = auth.uid()
  LIMIT 1;

  IF v_actor_id IS NULL THEN
    RAISE EXCEPTION 'User not found';
  END IF;

  -- D64 (PR 3c): nothing is written while the module is off.
  IF NOT public.rbp_module_active(v_tenant_id, 'tih') THEN
    RAISE EXCEPTION 'module.inactive' USING ERRCODE = '42501';
  END IF;

  IF p_level < 1 OR p_level > 5 THEN
    RAISE EXCEPTION 'Level must be between 1 and 5';
  END IF;

  IF NOT public.is_tenant_admin() THEN
    IF NOT EXISTS (
      SELECT 1 FROM public.ec_job_information eji
      WHERE eji.user_id   = p_user_id
        AND eji.manager_id = v_actor_id
        AND eji.tenant_id  = v_tenant_id
        AND eji.end_date IS NULL
    ) THEN
      RAISE EXCEPTION 'Not authorized: not a direct manager or admin';
    END IF;
  END IF;

  SELECT es.manager_assessed_level INTO v_old_level
  FROM public.employee_skills es
  WHERE es.tenant_id = v_tenant_id
    AND es.user_id   = p_user_id
    AND es.skill_id  = p_skill_id;

  UPDATE public.employee_skills
  SET manager_assessed_level = p_level,
      manager_assessed_at    = now(),
      manager_assessed_by    = v_actor_id,
      updated_at             = now()
  WHERE tenant_id = v_tenant_id
    AND user_id   = p_user_id
    AND skill_id  = p_skill_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Employee skill record not found';
  END IF;

  PERFORM public.write_audit_log(
    v_tenant_id,
    v_actor_id,
    'tih.manager_assessment',
    'employee_skills',
    p_user_id::text || ':' || p_skill_id::text,
    jsonb_build_object('old_level', v_old_level, 'new_level', p_level)
  );
END;
$function$;

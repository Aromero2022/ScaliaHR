-- D68 (Phase 11 PR 6b-2, item 4): a token whose tenant_id is empty opens no
-- data through the Data API, functions included.
--
-- While a change of password is pending (and, since PR 6b-1, while the MFA
-- step is pending: decision 17) the hook writes tenant_id as '', which
-- requesting_tenant_id() reads as NULL, and RLS shows that token nothing. A SECURITY DEFINER function runs past RLS, so it has to
-- take the tenant from the token itself (requesting_tenant_id()), as
-- anonymize_user, get_direct_reports and upsert_self_assessment do. Three did
-- not:
--
-- 1. effective_record_at(table, user, date) checked neither the tenant nor
--    the caller: any session, of any tenant, read a person's job, pay or
--    personal record by user id. Nothing in the app calls it (the pages read
--    through RLS), so nobody may execute it any more: anon, authenticated and
--    prisma_app lose EXECUTE. Its owner (migrations, psql) keeps it.
-- 2. export_user_data(user) found the caller by auth_uid alone: a token
--    without a tenant exported the person's own record.
-- 3. set_manager_assessment(user, skill, level) found the caller by auth_uid
--    alone: a manager's token without a tenant wrote a report's assessment.
--
-- 2 and 3 now find the caller only in the token's tenant, and refuse a token
-- without one as an unknown caller; their bodies are otherwise those of
-- 20261024010000 and 20261210000100. integration/aal1-data-api.test.ts pins
-- the list of SECURITY DEFINER functions authenticated may execute, checks
-- that none finds the caller by auth_uid without the token's tenant, and
-- calls these three (and get_direct_reports) with such a token.

-- ─── 1. effective_record_at: nobody executes it ─────────────────────────────
REVOKE EXECUTE ON FUNCTION public.effective_record_at(text, uuid, date) FROM PUBLIC, anon, authenticated, service_role, prisma_app;

-- ─── 2. export_user_data: the caller in the token's tenant ──────────────────
CREATE OR REPLACE FUNCTION public.export_user_data(p_user_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_tenant_id uuid;
  v_actor_id  uuid;
  v_result    jsonb := '{}'::jsonb;
  v_user      jsonb;
  v_jobs      jsonb;
  v_comp      jsonb;
  v_pi        jsonb;
BEGIN
  SELECT u.id, u.tenant_id INTO v_actor_id, v_tenant_id
  FROM public.users u
  WHERE u.auth_uid = auth.uid()
    AND u.tenant_id = public.requesting_tenant_id()
  LIMIT 1;

  IF v_actor_id IS NULL THEN
    RAISE EXCEPTION 'Caller not found';
  END IF;

  IF v_actor_id <> p_user_id AND NOT public.is_tenant_admin() THEN
    RAISE EXCEPTION 'Only the data subject or a tenant admin can export user data';
  END IF;

  SELECT to_jsonb(u.*) INTO v_user
    FROM public.users u
    WHERE u.id = p_user_id AND u.tenant_id = v_tenant_id;

  IF v_user IS NULL THEN
    RAISE EXCEPTION 'User not found: %', p_user_id;
  END IF;

  SELECT coalesce(jsonb_agg(to_jsonb(j.*) ORDER BY j.start_date DESC), '[]'::jsonb)
    INTO v_jobs
    FROM public.ec_job_information j
    WHERE j.user_id = p_user_id AND j.tenant_id = v_tenant_id;

  SELECT coalesce(jsonb_agg(to_jsonb(c.*) ORDER BY c.start_date DESC), '[]'::jsonb)
    INTO v_comp
    FROM public.ec_compensation c
    WHERE c.user_id = p_user_id AND c.tenant_id = v_tenant_id;

  SELECT coalesce(jsonb_agg(to_jsonb(p.*) ORDER BY p.start_date DESC), '[]'::jsonb)
    INTO v_pi
    FROM public.ec_personal_information p
    WHERE p.user_id = p_user_id AND p.tenant_id = v_tenant_id;

  v_result := jsonb_build_object(
    'user',                 v_user,
    'job_information',      v_jobs,
    'compensation',         v_comp,
    'personal_information', v_pi,
    'exported_at',          now()::text
  );

  RETURN v_result;
END;
$function$;

-- ─── 3. set_manager_assessment: the caller in the token's tenant ────────────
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
    AND u.tenant_id = public.requesting_tenant_id()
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

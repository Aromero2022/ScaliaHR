-- D63, Phase 11 PR 2c: insert_effective_record authorizes by RBP, not app_role.
--
-- Before: only a caller whose JWT carried app_role owner or hr_admin could
-- call it, whatever their RBP roles said (Known Risk «insert_effective_record
-- Authorizes by app_role, Not RBP»). Now:
--   * the subject must be in rbp_user_ids(tenant, caller, key, 'edit'), with
--     one key per table: ec.manage_employees for ec_job_information and
--     ec_personal_information, ec.manage_compensation for ec_compensation;
--     the check runs before the current record is closed, so closing it never
--     takes the subject out of the caller's population first;
--   * nobody writes their own ec_compensation or ec_job_information unless
--     they pass is_tenant_admin(): a new job record replaces the current one,
--     so any of them sets the writer's own manager_id, position and
--     department, which the reporting populations and dynamic groups follow;
--   * the same 42501 for every refusal, so ids cannot be probed.
-- Everything else (closed list of tables, %I identifiers, the column list,
-- the tenant forced to requesting_tenant_id()) is unchanged.

CREATE OR REPLACE FUNCTION public.insert_effective_record(
  p_table   text,
  p_user_id uuid,
  p_data    jsonb,
  p_start   date DEFAULT CURRENT_DATE
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant_id uuid := public.requesting_tenant_id();
  v_caller_id uuid := public.current_app_user_id();
  v_key       text;
  v_new_id    uuid;
  v_columns   text[];
  v_unknown   text[];
BEGIN
  IF p_table NOT IN ('ec_job_information', 'ec_compensation', 'ec_personal_information') THEN
    RAISE EXCEPTION 'Invalid table: %', p_table USING ERRCODE = '22023';
  END IF;

  v_key := CASE p_table
    WHEN 'ec_compensation' THEN 'ec.manage_compensation'
    ELSE 'ec.manage_employees'
  END;

  IF v_tenant_id IS NULL
     OR v_caller_id IS NULL
     OR p_user_id IS NULL
     OR NOT EXISTS (
       SELECT 1 FROM public.users u WHERE u.id = p_user_id AND u.tenant_id = v_tenant_id
     )
     OR p_user_id NOT IN (
       SELECT public.rbp_user_ids(v_tenant_id, v_caller_id, v_key, 'edit'::public.rbp_action)
     )
     OR (p_user_id = v_caller_id
         AND p_table IN ('ec_compensation', 'ec_job_information')
         AND NOT public.is_tenant_admin()) THEN
    RAISE EXCEPTION 'Not authorized to write % for this person', p_table
      USING ERRCODE = '42501';
  END IF;

  SELECT array_agg(k ORDER BY k) INTO v_columns
  FROM jsonb_object_keys(coalesce(p_data, '{}'::jsonb)) k;

  SELECT array_agg(k ORDER BY k) INTO v_unknown
  FROM unnest(coalesce(v_columns, '{}')) k
  WHERE k IN ('id', 'tenant_id', 'user_id', 'start_date', 'end_date', 'sequence', 'created_at', 'updated_at')
     OR NOT EXISTS (
       SELECT 1 FROM pg_catalog.pg_attribute a
       WHERE a.attrelid = format('public.%I', p_table)::regclass
         AND a.attname = k AND a.attnum > 0 AND NOT a.attisdropped
     );

  IF v_unknown IS NOT NULL THEN
    RAISE EXCEPTION 'Columns not allowed for %: %', p_table, array_to_string(v_unknown, ', ')
      USING ERRCODE = '22023';
  END IF;

  EXECUTE format(
    'UPDATE public.%I SET end_date = $1, updated_at = now()
     WHERE tenant_id = $2 AND user_id = $3 AND end_date IS NULL',
    p_table
  ) USING p_start, v_tenant_id, p_user_id;

  EXECUTE format(
    'INSERT INTO public.%1$I (tenant_id, user_id, start_date, end_date%2$s)
     SELECT $1, $2, $3, NULL%3$s FROM jsonb_populate_record(NULL::public.%1$I, $4) r
     RETURNING id',
    p_table,
    coalesce((SELECT string_agg(format(', %I', c), '') FROM unnest(v_columns) c), ''),
    coalesce((SELECT string_agg(format(', r.%I', c), '') FROM unnest(v_columns) c), '')
  ) USING v_tenant_id, p_user_id, p_start, coalesce(p_data, '{}'::jsonb)
  INTO v_new_id;

  RETURN v_new_id;
END;
$$;

-- CREATE OR REPLACE keeps the grants; restated so this file is the whole truth.
REVOKE ALL ON FUNCTION public.insert_effective_record(text, uuid, jsonb, date) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.insert_effective_record(text, uuid, jsonb, date) TO authenticated;

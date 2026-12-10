-- D63 (#127): insert_effective_record writes only the fields the caller may write.
--
-- «Cambio de puesto» saved the new ec_job_information record with only the
-- fields its form sent, so a change of title left the manager out and the
-- employee left the manager's team. The Server Actions now build the new
-- record from the record in force on its start date, read under the caller's
-- RLS, with the form's fields on top (lib/ec/effective-record.ts). The
-- function checks every field the new record would write or drop, then
-- carries the values in force the call left out (a caller whose RLS hides
-- the record in force would otherwise empty it):
--
--   * a field is the column name with the table in front
--     (ec_job_information.manager_id); a permission row with no field_key
--     covers every field of its key, one with a field_key covers that field
--     only, as rbp_person_holds() already reads it;
--   * a column the call writes, or one the record in force has a value in
--     and the call leaves out (the new record would lose it), must have the
--     INSERT privilege of authenticated on that column and the caller must
--     hold the table's key with 'edit' over the person for that field, in
--     one of their grants' populations;
--   * otherwise the call is refused with 42501 and the columns in DETAIL,
--     before the record in force is closed. A field the caller may not write
--     is neither written by inheritance nor by the form: the change is
--     refused rather than saved without it;
--   * event_reason is the change's own reason, never carried, and it is not
--     a field of the person's data: only its column privilege applies.
--
-- The record in force is the one the picklist and reference triggers read
-- (the latest one starting on or before p_start). A change may not start
-- before a record of the person (22023, DETAIL later_record), so that record
-- is the latest one, the one the change closes; an advisory lock per person
-- and table keeps a change committed meanwhile from going unchecked.
-- Everything else is the
-- 20261206010000 function unchanged: the closed list of tables, one key per
-- table, the population check before anything is closed, nobody writing
-- their own pay or job record unless they pass is_tenant_admin(), the same
-- 42501 for every refusal of the person, the column list, the tenant forced
-- to requesting_tenant_id().

CREATE FUNCTION public.rbp_holds_field_over(
  p_tenant_id uuid, p_user_id uuid, p_target uuid, p_key text, p_action public.rbp_action, p_field_key text)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  -- p_field_key NULL asks for the key as a whole: only rows with no field_key answer it.
  SELECT public.rbp_module_active(p_tenant_id, p_key) AND EXISTS (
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
      AND (rp.field_key IS NULL OR rp.field_key = p_field_key)
      AND public.rbp_target_in_population(p_tenant_id, p_user_id, p_target, rg.target_population::text, rg.target_group_id)
  );
$$;

REVOKE ALL ON FUNCTION public.rbp_holds_field_over(uuid, uuid, uuid, text, public.rbp_action, text)
  FROM PUBLIC, anon, authenticated, service_role, prisma_app;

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
  v_tenant_id  uuid := public.requesting_tenant_id();
  v_caller_id  uuid := public.current_app_user_id();
  v_key        text;
  v_table      regclass;
  v_new_id     uuid;
  v_columns    text[];
  v_unknown    text[];
  v_in_force   jsonb;
  v_all_fields boolean;
  v_refused    text[];
  v_later      boolean;
BEGIN
  IF p_table NOT IN ('ec_job_information', 'ec_compensation', 'ec_personal_information') THEN
    RAISE EXCEPTION 'Invalid table: %', p_table USING ERRCODE = '22023';
  END IF;
  v_table := format('public.%I', p_table)::regclass;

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

  p_data := coalesce(p_data, '{}'::jsonb);

  SELECT array_agg(k ORDER BY k) INTO v_columns
  FROM jsonb_object_keys(p_data) k;

  SELECT array_agg(k ORDER BY k) INTO v_unknown
  FROM unnest(coalesce(v_columns, '{}')) k
  WHERE k IN ('id', 'tenant_id', 'user_id', 'start_date', 'end_date', 'sequence', 'created_at', 'updated_at')
     OR NOT EXISTS (
       SELECT 1 FROM pg_catalog.pg_attribute a
       WHERE a.attrelid = v_table AND a.attname = k AND a.attnum > 0 AND NOT a.attisdropped
     );

  IF v_unknown IS NOT NULL THEN
    RAISE EXCEPTION 'Columns not allowed for %: %', p_table, array_to_string(v_unknown, ', ')
      USING ERRCODE = '22023';
  END IF;

  -- #127: one change of a person's records at a time, so the record checked below is the one the
  -- change closes and carries (a change committed meanwhile is read, not lost).
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_table || ':' || p_user_id::text, 0));

  -- A change starts on or after every record of the person: before one, the record it closes and
  -- carries would not be the one in force on its date (and its range would cut a later one).
  EXECUTE format(
    'SELECT EXISTS (SELECT 1 FROM public.%I r WHERE r.tenant_id = $1 AND r.user_id = $2 AND r.start_date > $3)',
    p_table
  ) INTO v_later USING v_tenant_id, p_user_id, p_start;
  IF v_later THEN
    RAISE EXCEPTION 'A record of % starts after %', p_table, p_start
      USING ERRCODE = '22023', DETAIL = 'later_record';
  END IF;

  -- #127: the record in force on p_start, as the picklist and reference triggers read it.
  EXECUTE format(
    'SELECT to_jsonb(r) FROM public.%I r
     WHERE r.tenant_id = $1 AND r.user_id = $2 AND r.start_date <= $3
     ORDER BY r.start_date DESC, r.created_at DESC
     LIMIT 1',
    p_table
  ) INTO v_in_force USING v_tenant_id, p_user_id, p_start;

  -- One question for the key as a whole; a field-scoped holder is asked field by field.
  v_all_fields := public.rbp_holds_field_over(v_tenant_id, v_caller_id, p_user_id, v_key, 'edit', NULL);

  SELECT array_agg(a.attname::text ORDER BY a.attname) INTO v_refused
  FROM pg_catalog.pg_attribute a
  WHERE a.attrelid = v_table AND a.attnum > 0 AND NOT a.attisdropped
    AND a.attname NOT IN ('id', 'tenant_id', 'user_id', 'start_date', 'end_date', 'sequence', 'created_at', 'updated_at')
    -- Written by the call, or in force with a value the new record would lose.
    AND (p_data ? a.attname::text OR (a.attname <> 'event_reason' AND (v_in_force ->> a.attname::text) IS NOT NULL))
    AND NOT (
      pg_catalog.has_column_privilege('authenticated', v_table, a.attname, 'INSERT')
      AND (a.attname = 'event_reason'
           OR v_all_fields
           OR public.rbp_holds_field_over(v_tenant_id, v_caller_id, p_user_id, v_key, 'edit', p_table || '.' || a.attname))
    );

  IF v_refused IS NOT NULL THEN
    RAISE EXCEPTION 'Not authorized to write % for this person', p_table
      USING ERRCODE = '42501', DETAIL = array_to_string(v_refused, ',');
  END IF;

  -- #127: a field the call leaves out keeps its value in force, as the app builds the record; the
  -- database does it too, so a caller whose RLS hides the record in force (an edit without the
  -- view) does not empty it. Only values checked above are carried: in force and not null.
  p_data := (pg_catalog.jsonb_strip_nulls(coalesce(v_in_force, '{}'::jsonb))
             - ARRAY['id', 'tenant_id', 'user_id', 'start_date', 'end_date', 'sequence', 'created_at', 'updated_at', 'event_reason'])
            || p_data;
  SELECT array_agg(k ORDER BY k) INTO v_columns
  FROM jsonb_object_keys(p_data) k;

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
  ) USING v_tenant_id, p_user_id, p_start, p_data
  INTO v_new_id;

  RETURN v_new_id;
END;
$$;

-- CREATE OR REPLACE keeps the grants; restated so this file is the whole truth.
REVOKE ALL ON FUNCTION public.insert_effective_record(text, uuid, jsonb, date) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.insert_effective_record(text, uuid, jsonb, date) TO authenticated;

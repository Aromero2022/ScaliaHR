-- D73 (PR 127, PR B): a change in the middle of a person's history, and
-- 'edit' implies 'view'.
--
-- PR A wrote a change only on or after the person's last record
-- (later_record): the record it closed and carried was the open one. Now:
--
--   * ec_field_states(): a field the actor may edit is a field they see
--     (the user's decision of 2026-12-17, as in SuccessFactors), so nobody
--     edits a value they cannot read. Who neither sees nor edits a field
--     still finds it hidden, and who only sees it reads it.
--   * ec_write_effective_record(): a change may start at any date on or after
--     the person's first record. It closes the record in force on its date
--     (that one, by id, never one that already ends earlier) and ends where
--     the next record starts («aplica hasta …»), so the records after it keep
--     their dates and values. It carries what is in force on ITS date. A
--     change before the first record is still refused (22023, later_record):
--     nothing is in force there to carry. The audit entry adds the record's
--     end date.
--   * ec_fields_in_force(): adds 'until', the start of the person's next
--     record after the date (null when none), so the dialog says until when
--     the change applies, and tells a date before the first record (no
--     record in force, a later one) from a person with no record at all.
--
-- The direct door of the Data API is unchanged: its policies take only an
-- open row (end_date IS NULL), so an insert in the middle of the history
-- overlaps the records after it and the EXCLUDE constraint refuses it; the
-- guard already compares an insert with the record in force on its own start
-- date.
--
-- CREATE OR REPLACE keeps each function's owner and grants; they are
-- restated as 20270101000100 left them.

-- ─── 'edit' implies 'view' ─────────────────────────────────────────────

CREATE OR REPLACE FUNCTION public.ec_field_states(p_tenant_id uuid, p_actor_id uuid, p_table text, p_user_id uuid)
RETURNS TABLE (field text, visible boolean, editable boolean)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  -- The rows of the table's keys the actor holds over the person, read once: a row with no field_key
  -- covers every field of its key, one with a field_key that field only (rbp_holds_field_over's rule).
  WITH held AS (
    SELECT DISTINCT rp.action, rp.field_key
    FROM public.group_members gm
    JOIN public.permission_groups pg
      ON pg.tenant_id = gm.tenant_id AND pg.id = gm.group_id AND pg.deleted_at IS NULL
    JOIN public.role_grants rg
      ON rg.tenant_id = gm.tenant_id AND rg.granted_group_id = gm.group_id AND rg.deleted_at IS NULL
    JOIN public.permission_roles pr
      ON pr.tenant_id = rg.tenant_id AND pr.id = rg.role_id AND pr.deleted_at IS NULL
    JOIN public.role_permissions rp
      ON rp.tenant_id = rg.tenant_id AND rp.role_id = rg.role_id AND rp.deleted_at IS NULL
    WHERE gm.tenant_id = p_tenant_id AND gm.user_id = p_actor_id AND gm.deleted_at IS NULL
      AND (
        (rp.action = 'edit'
         AND rp.permission_key = CASE p_table WHEN 'ec_compensation' THEN 'ec.manage_compensation' ELSE 'ec.manage_employees' END)
        OR (rp.action = 'view'
            AND rp.permission_key = ANY (CASE p_table
                                           WHEN 'ec_compensation' THEN ARRAY['ec.view_compensation']
                                           ELSE ARRAY['ec.view_team_profiles', 'ec.manage_employees'] END))
      )
      AND public.rbp_module_active(p_tenant_id, rp.permission_key)
      AND public.rbp_target_in_population(p_tenant_id, p_actor_id, p_user_id, rg.target_population::text, rg.target_group_id)
  ),
  fields AS (
    SELECT a.attrelid, a.attname::text AS field
    FROM pg_catalog.pg_attribute a
    WHERE a.attrelid = CASE p_table
                         WHEN 'ec_job_information' THEN 'public.ec_job_information'::regclass
                         WHEN 'ec_compensation' THEN 'public.ec_compensation'::regclass
                         WHEN 'ec_personal_information' THEN 'public.ec_personal_information'::regclass
                       END
      AND a.attnum > 0 AND NOT a.attisdropped
      AND a.attname NOT IN ('id', 'tenant_id', 'user_id', 'start_date', 'end_date', 'sequence', 'created_at', 'updated_at', 'event_reason')
  ),
  states AS (
    SELECT
      f.field,
      p_actor_id = p_user_id
        OR EXISTS (SELECT 1 FROM held h
                   WHERE h.action = 'view' AND (h.field_key IS NULL OR h.field_key = p_table || '.' || f.field)) AS viewed,
      pg_catalog.has_column_privilege('authenticated', f.attrelid, f.field, 'INSERT')
        AND EXISTS (SELECT 1 FROM held h
                    WHERE h.action = 'edit' AND (h.field_key IS NULL OR h.field_key = p_table || '.' || f.field)) AS editable
    FROM fields f
    WHERE p_tenant_id IS NOT NULL AND p_actor_id IS NOT NULL AND p_user_id IS NOT NULL
  )
  -- PR B: who may edit a field sees it, as in SuccessFactors; nobody edits blind.
  SELECT s.field, s.viewed OR s.editable, s.editable
  FROM states s;
$$;

REVOKE ALL ON FUNCTION public.ec_field_states(uuid, uuid, text, uuid)
  FROM PUBLIC, anon, authenticated, service_role, prisma_app;

-- ─── The writer, at any date from the first record ─────────────────────

CREATE OR REPLACE FUNCTION public.ec_write_effective_record(
  p_tenant_id uuid,
  p_actor_id  uuid,
  p_table     text,
  p_user_id   uuid,
  p_data      jsonb,
  p_start     date
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_table      regclass;
  v_new_id     uuid;
  v_written    jsonb;
  v_columns    text[];
  v_unknown    text[];
  v_in_force   jsonb;
  v_next       date;
  v_fields     text[];
  v_visible    text[];
  v_editable   text[];
  v_sent       jsonb;
  v_kept       jsonb;
  v_refused    text[];
  v_changed    text[];
  v_carried    text[];
  v_state      text;
BEGIN
  IF p_table NOT IN ('ec_job_information', 'ec_compensation', 'ec_personal_information') THEN
    RAISE EXCEPTION 'Invalid table: %', p_table USING ERRCODE = '22023';
  END IF;
  v_table := format('public.%I', p_table)::regclass;

  IF NOT public.ec_writer_reaches(p_tenant_id, p_actor_id, p_table, p_user_id) THEN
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

  -- PR 127: one change of a person's records at a time, so the records read below are the ones the
  -- change closes, carries and ends before (a change committed meanwhile is read, not lost).
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_table || ':' || p_user_id::text, 0));

  -- PR 127: the record in force on p_start, as the picklist and reference triggers read it.
  EXECUTE format(
    'SELECT to_jsonb(r) FROM public.%I r
     WHERE r.tenant_id = $1 AND r.user_id = $2 AND r.start_date <= $3
     ORDER BY r.start_date DESC, r.created_at DESC
     LIMIT 1',
    p_table
  ) INTO v_in_force USING p_tenant_id, p_user_id, p_start;

  -- PR B: the start of the person's next record, where the new one ends (null: it stays open). A person's
  -- records follow each other with no gap: every writer closes a record where the next one starts and the
  -- Data API takes only an open row. A gap could only come from outside them (an import); a change before
  -- it would end at that next start too, the user's rule («termina donde empieza el siguiente»).
  EXECUTE format(
    'SELECT min(r.start_date) FROM public.%I r WHERE r.tenant_id = $1 AND r.user_id = $2 AND r.start_date > $3',
    p_table
  ) INTO v_next USING p_tenant_id, p_user_id, p_start;

  -- A change starts on or after the person's first record: before it nothing is in force to carry.
  IF v_in_force IS NULL AND v_next IS NOT NULL THEN
    RAISE EXCEPTION 'A record of % starts after %', p_table, p_start
      USING ERRCODE = '22023', DETAIL = 'later_record';
  END IF;

  -- D73: what the actor sees and edits over the person, field by field.
  SELECT array_agg(s.field ORDER BY s.field),
         array_agg(s.field ORDER BY s.field) FILTER (WHERE s.visible),
         array_agg(s.field ORDER BY s.field) FILTER (WHERE s.editable)
  INTO v_fields, v_visible, v_editable
  FROM public.ec_field_states(p_tenant_id, p_actor_id, p_table, p_user_id) s;

  -- D73: the values sent and the ones in force, typed as the columns store them, so an equal value
  -- spelled another way (50000 and 50000.00) is equal.
  EXECUTE format(
    'SELECT to_jsonb(jsonb_populate_record(NULL::public.%1$I, $1)), to_jsonb(jsonb_populate_record(NULL::public.%1$I, $2))',
    p_table
  ) INTO v_sent, v_kept USING p_data, coalesce(v_in_force, '{}'::jsonb);

  -- D73: a field the actor may not edit is refused when it is hidden from them (any value) or when the
  -- value sent is not the one in force. The reason is the change's own: only its column privilege.
  SELECT array_agg(k ORDER BY k) INTO v_refused
  FROM jsonb_object_keys(p_data) k
  WHERE CASE
          WHEN k = 'event_reason' THEN NOT pg_catalog.has_column_privilege('authenticated', v_table, k, 'INSERT')
          ELSE NOT (k = ANY (coalesce(v_editable, '{}')))
               AND (NOT (k = ANY (coalesce(v_visible, '{}'))) OR (v_sent -> k) IS DISTINCT FROM (v_kept -> k))
        END;

  IF v_refused IS NOT NULL THEN
    RAISE EXCEPTION 'Not authorized to write % for this person', p_table
      USING ERRCODE = '42501', DETAIL = array_to_string(v_refused, ',');
  END IF;

  -- PR 127 / D73: a field the call leaves out keeps its value in force, whatever the actor may see or
  -- edit: the new record is carried, never emptied. The reason is never carried.
  p_data := (pg_catalog.jsonb_strip_nulls(coalesce(v_in_force, '{}'::jsonb))
             - ARRAY['id', 'tenant_id', 'user_id', 'start_date', 'end_date', 'sequence', 'created_at', 'updated_at', 'event_reason'])
            || p_data;
  SELECT array_agg(k ORDER BY k) INTO v_columns
  FROM jsonb_object_keys(p_data) k;

  -- PR B: the record in force ends where the new one starts; one that already ends by then keeps its
  -- end (closing it there would stretch it). The records after p_start are not touched.
  IF v_in_force IS NOT NULL THEN
    EXECUTE format(
      'UPDATE public.%I SET end_date = $1, updated_at = now()
       WHERE tenant_id = $2 AND user_id = $3 AND id = $4 AND (end_date IS NULL OR end_date > $1)',
      p_table
    ) USING p_start, p_tenant_id, p_user_id, (v_in_force ->> 'id')::uuid;
  END IF;

  EXECUTE format(
    'INSERT INTO public.%1$I AS n (tenant_id, user_id, start_date, end_date%2$s)
     SELECT $1, $2, $3, $5%3$s FROM jsonb_populate_record(NULL::public.%1$I, $4) r
     RETURNING n.id, to_jsonb(n)',
    p_table,
    coalesce((SELECT string_agg(format(', %I', c), '') FROM unnest(v_columns) c), ''),
    coalesce((SELECT string_agg(format(', r.%I', c), '') FROM unnest(v_columns) c), '')
  ) USING p_tenant_id, p_user_id, p_start, p_data, v_next
  INTO v_new_id, v_written;

  -- D73: what the record changed and what it carried with its value in force, as written (after the
  -- triggers), names only. A field empty before and after is neither.
  SELECT array_agg(c ORDER BY c) FILTER (
           WHERE coalesce(v_written -> c, 'null'::jsonb) IS DISTINCT FROM coalesce(v_in_force -> c, 'null'::jsonb)),
         array_agg(c ORDER BY c) FILTER (
           WHERE coalesce(v_in_force -> c, 'null'::jsonb) <> 'null'::jsonb
             AND (v_written -> c) IS NOT DISTINCT FROM (v_in_force -> c))
  INTO v_changed, v_carried
  FROM unnest(coalesce(v_fields, '{}')) c;

  -- In the write's transaction. write_audit_log() records the session's tenant and user, so the tenant
  -- written is checked to be the session's; anything that keeps the entry from being written undoes
  -- the write (P0001, never a refusal the callers would read as the actor's permissions).
  BEGIN
    IF p_tenant_id IS DISTINCT FROM public.requesting_tenant_id() THEN
      RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'ec.audit_failed';
    END IF;
    PERFORM public.write_audit_log(
      p_tenant_id, p_actor_id, 'EC_RECORD_WRITTEN', p_table, v_new_id::text,
      jsonb_build_object(
        'userId', p_user_id, 'startDate', p_start, 'endDate', v_next,
        'eventReason', p_data ->> 'event_reason', 'writerId', p_actor_id,
        'changed', to_jsonb(coalesce(v_changed, '{}'::text[])),
        'carried', to_jsonb(coalesce(v_carried, '{}'::text[]))));
  EXCEPTION WHEN OTHERS THEN
    -- The cause's SQLSTATE travels as the HINT (never its message, which could carry a value), so a
    -- failure of the log can be told apart in the server's log.
    GET STACKED DIAGNOSTICS v_state = RETURNED_SQLSTATE;
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'ec.audit_failed', HINT = v_state;
  END;

  RETURN v_new_id;
END;
$$;

REVOKE ALL ON FUNCTION public.ec_write_effective_record(uuid, uuid, text, uuid, jsonb, date)
  FROM PUBLIC, anon, authenticated, service_role, prisma_app;

-- ─── The record in force, and until when a change on that date applies ──

-- As 20270101000100, plus 'until': the start of the person's next record after p_on (null when
-- none). start_date null with an 'until' is a date before the first record.
CREATE OR REPLACE FUNCTION public.ec_fields_in_force(p_table text, p_user_id uuid, p_on date)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant   uuid;
  v_actor    uuid;
  v_row      jsonb;
  v_until    date;
  v_visible  text[];
  v_editable text[];
BEGIN
  -- A pooled connection keeps an empty setting after a transaction that set claims: no session.
  IF nullif(current_setting('request.jwt.claims', true), '') IS NULL THEN
    RETURN NULL;
  END IF;
  v_tenant := public.requesting_tenant_id();
  v_actor := public.current_app_user_id();
  IF p_on IS NULL OR NOT public.ec_writer_reaches(v_tenant, v_actor, p_table, p_user_id) THEN
    RETURN NULL;
  END IF;

  EXECUTE format(
    'SELECT to_jsonb(r) FROM public.%I r
     WHERE r.tenant_id = $1 AND r.user_id = $2 AND r.start_date <= $3
     ORDER BY r.start_date DESC, r.created_at DESC
     LIMIT 1',
    p_table
  ) INTO v_row USING v_tenant, p_user_id, p_on;

  EXECUTE format(
    'SELECT min(r.start_date) FROM public.%I r WHERE r.tenant_id = $1 AND r.user_id = $2 AND r.start_date > $3',
    p_table
  ) INTO v_until USING v_tenant, p_user_id, p_on;

  SELECT coalesce(array_agg(s.field ORDER BY s.field) FILTER (WHERE s.visible), '{}'),
         coalesce(array_agg(s.field ORDER BY s.field) FILTER (WHERE s.editable), '{}')
  INTO v_visible, v_editable
  FROM public.ec_field_states(v_tenant, v_actor, p_table, p_user_id) s;

  RETURN jsonb_build_object(
    'start_date', v_row -> 'start_date',
    'until', to_jsonb(v_until),
    'values', (SELECT coalesce(jsonb_object_agg(c, coalesce(v_row -> c, 'null'::jsonb)), '{}'::jsonb)
               FROM unnest(v_visible) c),
    'visible', to_jsonb(v_visible),
    'editable', to_jsonb(v_editable));
END;
$$;

REVOKE ALL ON FUNCTION public.ec_fields_in_force(text, uuid, date) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.ec_fields_in_force(text, uuid, date) TO prisma_app;

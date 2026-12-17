-- D73 (PR 127, PR A): the fields a writer may see but not edit, or not even see,
-- are carried from the record in force, as SuccessFactors' Job Information
-- carries them.
--
-- D63 refused a change whenever the record in force had a value in a field
-- the writer could not edit (the new record would have to write it or lose
-- it). Now the new record carries that value, and the writer cannot alter it
-- by any path:
--
--   * ec_field_states() answers, per field of the table (its columns but the
--     record's identity and dates and the change's reason), whether the actor
--     sees it and whether they may edit it over the person:
--       - edit: INSERT privilege of authenticated on the column, and the
--         table's write key (ec.manage_employees, or ec.manage_compensation
--         for pay) with 'edit', as a whole (no field_key) or for that field,
--         in a grant whose population holds the person: D63's question;
--       - view: the person is the actor (their own record, as RLS reads it),
--         or the actor holds a read key of the table with 'view' (job and
--         personal data: ec.view_team_profiles or ec.manage_employees; pay:
--         ec.view_compensation), as a whole or for that field, over the
--         person. 'edit' alone is not 'view', as RLS reads it: an editor
--         without view edits the field blind (its value is never shown), as
--         D63 allowed;
--       - a field neither seen nor edited is hidden.
--   * ec_writer_reaches() asks D66's questions (the tenant, the population of
--     the write key with 'edit', the self-record rule) and one more: the actor
--     may edit at least one field of the table over the person. A writer with
--     nothing of a table to change writes no record of it.
--   * ec_write_effective_record() (the single writer: the immediate path, the
--     submit's dry run and the final approval) refuses, with 42501 and the
--     columns in DETAIL, a value the call sends for a field the actor may not
--     edit when the field is hidden from them (any value, even the one in
--     force: an equal value passing would let a caller probe it), or when it
--     is visible and the value differs from the one in force (compared typed,
--     as the column stores it; null over a value differs). A visible field
--     sent with the value in force passes. Every field the call leaves out
--     keeps its value in force, whatever the actor's permissions: the record
--     is carried, never emptied.
--   * The writer records the write in the audit log in the same transaction
--     (EC_RECORD_WRITTEN): the fields whose value changed and the ones carried
--     with their value in force, names only, never a value. write_audit_log()
--     records the session's tenant and user: on the final approval, the
--     approver; writerId names the person whose permissions wrote it (the
--     initiator, D66).
--   * ec_fields_in_force() gives the app the record in force on a date with
--     only the fields the actor sees, and which of them they may edit, for a
--     person they may write. Only prisma_app executes it: the Data API never
--     reaches it (effective_record_at was revoked for reading across tenants,
--     20261224000300).
--   * A direct write through the Data API (D63's door: INSERT and UPDATE of
--     authenticated and prisma_app under RESTRICTIVE policies that never ask
--     the field) alters no field the session's user may not edit over the
--     person: a trigger refuses it with 42501 and the columns in DETAIL
--     (ec_direct_write_fields_guard, at the end of this file). An UPDATE is
--     compared with the row it changes; an INSERT with the record in force
--     on its start date, and one by a writer with a hidden field of the
--     table is refused (it could only lose that value).
--
-- Everything else is the D66 writer unchanged: the closed list of tables, the
-- population check before anything is closed, the self-record rule, the
-- columns allowed, the lock per person and table, later_record, the record in
-- force as the triggers read it, closing and inserting.

-- ─── What the actor sees and edits, field by field ─────────────────────

CREATE FUNCTION public.ec_field_states(p_tenant_id uuid, p_actor_id uuid, p_table text, p_user_id uuid)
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
  )
  SELECT
    f.field,
    p_actor_id = p_user_id
      OR EXISTS (SELECT 1 FROM held h
                 WHERE h.action = 'view' AND (h.field_key IS NULL OR h.field_key = p_table || '.' || f.field)),
    pg_catalog.has_column_privilege('authenticated', f.attrelid, f.field, 'INSERT')
      AND EXISTS (SELECT 1 FROM held h
                  WHERE h.action = 'edit' AND (h.field_key IS NULL OR h.field_key = p_table || '.' || f.field))
  FROM fields f
  WHERE p_tenant_id IS NOT NULL AND p_actor_id IS NOT NULL AND p_user_id IS NOT NULL;
$$;

REVOKE ALL ON FUNCTION public.ec_field_states(uuid, uuid, text, uuid)
  FROM PUBLIC, anon, authenticated, service_role, prisma_app;

-- ─── Who reaches the person ────────────────────────────────────────────

-- The writer's first question, asked by the read below too: the person is of the tenant, in one of the
-- actor's populations of the table's write key with 'edit', nobody writes their own pay or job
-- record without an admin role, and the actor may edit at least one field of the table over the
-- person. The write key covers job and personal data alike, so 'edit' on one field of the job record
-- reaches the personal record too; a writer with no field of a table to change writes no record of
-- it (it would only carry the one in force), as before D73, when a field without permission was refused.
CREATE FUNCTION public.ec_writer_reaches(p_tenant_id uuid, p_actor_id uuid, p_table text, p_user_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT coalesce(
    p_tenant_id IS NOT NULL
    AND p_actor_id IS NOT NULL
    AND p_user_id IS NOT NULL
    AND p_table IN ('ec_job_information', 'ec_compensation', 'ec_personal_information')
    AND EXISTS (
      SELECT 1 FROM public.users u WHERE u.id = p_user_id AND u.tenant_id = p_tenant_id
    )
    AND p_user_id IN (
      SELECT public.rbp_user_ids(
        p_tenant_id, p_actor_id,
        CASE p_table WHEN 'ec_compensation' THEN 'ec.manage_compensation' ELSE 'ec.manage_employees' END,
        'edit'::public.rbp_action)
    )
    AND NOT (p_user_id = p_actor_id
             AND p_table IN ('ec_compensation', 'ec_job_information')
             AND NOT EXISTS (
               SELECT 1
               FROM public.role_grants rg
               JOIN public.permission_roles pr ON pr.id = rg.role_id AND pr.tenant_id = rg.tenant_id AND pr.deleted_at IS NULL
               JOIN public.permission_groups pg ON pg.id = rg.granted_group_id AND pg.tenant_id = rg.tenant_id AND pg.deleted_at IS NULL
               JOIN public.group_members gm ON gm.group_id = rg.granted_group_id AND gm.tenant_id = rg.tenant_id AND gm.deleted_at IS NULL
               WHERE pr.is_admin_role = true
                 AND rg.deleted_at IS NULL
                 AND rg.tenant_id = p_tenant_id
                 AND gm.user_id = p_actor_id
             ))
    AND EXISTS (
      SELECT 1 FROM public.ec_field_states(p_tenant_id, p_actor_id, p_table, p_user_id) s WHERE s.editable
    ),
    false);
$$;

REVOKE ALL ON FUNCTION public.ec_writer_reaches(uuid, uuid, text, uuid)
  FROM PUBLIC, anon, authenticated, service_role, prisma_app;

-- ─── The writer ────────────────────────────────────────────────────────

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
  v_fields     text[];
  v_visible    text[];
  v_editable   text[];
  v_sent       jsonb;
  v_kept       jsonb;
  v_refused    text[];
  v_later      boolean;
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

  -- #127: one change of a person's records at a time, so the record checked below is the one the
  -- change closes and carries (a change committed meanwhile is read, not lost).
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_table || ':' || p_user_id::text, 0));

  -- A change starts on or after every record of the person: before one, the record it closes and
  -- carries would not be the one in force on its date (and its range would cut a later one).
  EXECUTE format(
    'SELECT EXISTS (SELECT 1 FROM public.%I r WHERE r.tenant_id = $1 AND r.user_id = $2 AND r.start_date > $3)',
    p_table
  ) INTO v_later USING p_tenant_id, p_user_id, p_start;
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
  ) INTO v_in_force USING p_tenant_id, p_user_id, p_start;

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

  -- #127 / D73: a field the call leaves out keeps its value in force, whatever the actor may see or
  -- edit: the new record is carried, never emptied. The reason is never carried.
  p_data := (pg_catalog.jsonb_strip_nulls(coalesce(v_in_force, '{}'::jsonb))
             - ARRAY['id', 'tenant_id', 'user_id', 'start_date', 'end_date', 'sequence', 'created_at', 'updated_at', 'event_reason'])
            || p_data;
  SELECT array_agg(k ORDER BY k) INTO v_columns
  FROM jsonb_object_keys(p_data) k;

  EXECUTE format(
    'UPDATE public.%I SET end_date = $1, updated_at = now()
     WHERE tenant_id = $2 AND user_id = $3 AND end_date IS NULL',
    p_table
  ) USING p_start, p_tenant_id, p_user_id;

  EXECUTE format(
    'INSERT INTO public.%1$I AS n (tenant_id, user_id, start_date, end_date%2$s)
     SELECT $1, $2, $3, NULL%3$s FROM jsonb_populate_record(NULL::public.%1$I, $4) r
     RETURNING n.id, to_jsonb(n)',
    p_table,
    coalesce((SELECT string_agg(format(', %I', c), '') FROM unnest(v_columns) c), ''),
    coalesce((SELECT string_agg(format(', r.%I', c), '') FROM unnest(v_columns) c), '')
  ) USING p_tenant_id, p_user_id, p_start, p_data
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
        'userId', p_user_id, 'startDate', p_start, 'eventReason', p_data ->> 'event_reason', 'writerId', p_actor_id,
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

-- CREATE OR REPLACE keeps the grants; restated as 20261221000100 left them: only its functions call it.
REVOKE ALL ON FUNCTION public.ec_write_effective_record(uuid, uuid, text, uuid, jsonb, date)
  FROM PUBLIC, anon, authenticated, service_role, prisma_app;

-- ─── The record in force, as the actor may see it ──────────────────────

-- The dialog's values: the record in force on p_on (the latest one starting on or before it), with
-- only the fields the session's user sees over the person, and which of those they may edit. NULL
-- when they may not write the person's records in this table (another tenant's person included), so
-- nothing is read for a caller who could not write. start_date is null when nothing is in force.
CREATE FUNCTION public.ec_fields_in_force(p_table text, p_user_id uuid, p_on date)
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

  SELECT coalesce(array_agg(s.field ORDER BY s.field) FILTER (WHERE s.visible), '{}'),
         coalesce(array_agg(s.field ORDER BY s.field) FILTER (WHERE s.editable), '{}')
  INTO v_visible, v_editable
  FROM public.ec_field_states(v_tenant, v_actor, p_table, p_user_id) s;

  RETURN jsonb_build_object(
    'start_date', v_row -> 'start_date',
    'values', (SELECT coalesce(jsonb_object_agg(c, coalesce(v_row -> c, 'null'::jsonb)), '{}'::jsonb)
               FROM unnest(v_visible) c),
    'visible', to_jsonb(v_visible),
    'editable', to_jsonb(v_editable));
END;
$$;

REVOKE ALL ON FUNCTION public.ec_fields_in_force(text, uuid, date) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.ec_fields_in_force(text, uuid, date) TO prisma_app;

-- ─── A direct write through the Data API ───────────────────────────────

-- D63 kept a direct door to the three tables: authenticated and prisma_app hold INSERT and UPDATE,
-- and the RESTRICTIVE policies ask the table's write key with 'edit' over the person, the
-- self-record rule and an open row, never the field. There a writer corrects the open record in
-- place, closes it and inserts the next one, or creates the first one. Without a check per field,
-- 'edit' on the job title alone would change the manager directly, outside the writer above, or
-- close the record and insert one without it. So a direct write alters no field the session's user
-- may not edit over the person (ec_field_guard.refused_fields): it is refused with 42501 and the columns
-- in DETAIL, as the writer refuses. The record's identity and dates and the change's reason are not
-- fields.
--
-- The writer and the other SECURITY DEFINER functions run as postgres and decide for themselves, so
-- they are not checked again: the trigger runs as the statement's role (SECURITY INVOKER), and only
-- a statement of another role is a direct write (fail-closed: every role but the owners is checked).

-- What a direct write of the person's record may not do, for the session's user (without a session
-- every field is hidden from them):
--   * an INSERT or an UPDATE, when the table has a field they may neither see nor edit: the new record
--     would have to hold a value they do not see or lose it, so they write through the functions above,
--     which carry it; and an UPDATE answered by its value would tell them whether a guess at the hidden
--     one was right. The answer names those fields and rests on their permissions alone, never on a
--     value;
--   * a field they see but may not edit whose value is not the baseline: the row before an UPDATE
--     (p_old), and for an INSERT the record in force on its start date in the session's tenant (none:
--     empty, so a column's default counts as a value), compared as the columns store them;
--   * an UPDATE that changes a field they see but may not edit, or moves the start of a record holding
--     a value of one (that moves the value in time); the trigger refuses first one that moves the record
--     to another person or tenant.
-- It reads the values of the fields the user sees over the person only. The trigger below runs as the
-- statement's role, so the roles holding INSERT or UPDATE on the tables execute it; it lives in a
-- schema of its own that PostgREST does not expose (config.toml: public and storage), as rbp_refresh
-- and ops do, so the Data API never reaches it, and the session functions reviewed in 6b-2
-- (aal1-data-api.test.ts) stay as they were.
CREATE SCHEMA ec_field_guard;
REVOKE ALL ON SCHEMA ec_field_guard FROM PUBLIC, anon, authenticated, service_role, prisma_app;
GRANT USAGE ON SCHEMA ec_field_guard TO authenticated, prisma_app;

CREATE FUNCTION ec_field_guard.refused_fields(p_table text, p_new jsonb, p_old jsonb)
RETURNS text[]
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant  uuid := public.requesting_tenant_id();
  v_user_id uuid := (p_new ->> 'user_id')::uuid;
  v_base    jsonb := p_old;
  v_refused text[];
BEGIN
  IF p_table IS NULL OR p_table NOT IN ('ec_job_information', 'ec_compensation', 'ec_personal_information') THEN
    RAISE EXCEPTION 'Invalid table: %', p_table USING ERRCODE = '22023';
  END IF;

  IF p_old IS NULL AND v_tenant IS NOT NULL AND v_user_id IS NOT NULL THEN
    -- The record in force on the new record's start date, as the writer reads it.
    EXECUTE format(
      'SELECT to_jsonb(r) FROM public.%I r
       WHERE r.tenant_id = $1 AND r.user_id = $2 AND r.start_date <= $3
       ORDER BY r.start_date DESC, r.created_at DESC
       LIMIT 1',
      p_table
    ) INTO v_base USING v_tenant, v_user_id, (p_new ->> 'start_date')::date;
  END IF;

  WITH states AS (
    SELECT s.field, s.visible, s.editable
    FROM public.ec_field_states(v_tenant, public.current_app_user_id(), p_table, v_user_id) s
  ),
  fields AS (
    SELECT k AS field, coalesce(st.visible, false) AS visible, coalesce(st.editable, false) AS editable
    FROM pg_catalog.jsonb_object_keys(p_new) AS k
    LEFT JOIN states st ON st.field = k
    WHERE k NOT IN ('id', 'tenant_id', 'user_id', 'start_date', 'end_date', 'sequence', 'created_at', 'updated_at', 'event_reason')
  )
  SELECT array_agg(f.field ORDER BY f.field) INTO v_refused
  FROM fields f
  WHERE NOT f.editable
    AND CASE
          WHEN NOT f.visible THEN true
          WHEN p_old IS NOT NULL THEN (p_new -> f.field) IS DISTINCT FROM (p_old -> f.field)
                                      -- Moving the record's start moves every value in it in time.
                                      OR ((p_new -> 'start_date') IS DISTINCT FROM (p_old -> 'start_date')
                                          AND coalesce(p_old -> f.field, 'null'::jsonb) <> 'null'::jsonb)
          ELSE coalesce(p_new -> f.field, 'null'::jsonb) IS DISTINCT FROM coalesce(v_base -> f.field, 'null'::jsonb)
        END;

  RETURN coalesce(v_refused, '{}');
END;
$$;

REVOKE ALL ON FUNCTION ec_field_guard.refused_fields(text, jsonb, jsonb) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION ec_field_guard.refused_fields(text, jsonb, jsonb) TO authenticated, prisma_app;

CREATE FUNCTION public.ec_direct_write_fields_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_refused text[];
BEGIN
  IF current_user IN ('postgres', 'supabase_admin') THEN
    RETURN NEW;
  END IF;

  -- A record stays its person's and its tenant's: moved to another person, it would bring them values
  -- the writer may not edit or see over them.
  IF TG_OP = 'UPDATE' AND (NEW.user_id IS DISTINCT FROM OLD.user_id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id) THEN
    RAISE EXCEPTION 'Not authorized to write % for this person', TG_TABLE_NAME
      USING ERRCODE = '42501',
            DETAIL = CASE WHEN NEW.user_id IS DISTINCT FROM OLD.user_id THEN 'user_id' ELSE 'tenant_id' END;
  END IF;

  v_refused := ec_field_guard.refused_fields(
    TG_TABLE_NAME,
    pg_catalog.to_jsonb(NEW),
    CASE WHEN TG_OP = 'UPDATE' THEN pg_catalog.to_jsonb(OLD) END);
  IF v_refused <> '{}' THEN
    RAISE EXCEPTION 'Not authorized to write % for this person', TG_TABLE_NAME
      USING ERRCODE = '42501', DETAIL = pg_catalog.array_to_string(v_refused, ',');
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.ec_direct_write_fields_guard() FROM PUBLIC, anon, authenticated, service_role, prisma_app;

-- Named to fire after D66's approval guard and D65's picklist check (BEFORE triggers fire by name, and
-- none after this one changes a column it compares): a record whose reason has a workflow, or a write
-- without a tenant, is refused by those first, with their own codes, as before.
CREATE TRIGGER rbp_field_edit_guard
  BEFORE INSERT OR UPDATE ON public.ec_job_information
  FOR EACH ROW EXECUTE FUNCTION public.ec_direct_write_fields_guard();
CREATE TRIGGER rbp_field_edit_guard
  BEFORE INSERT OR UPDATE ON public.ec_compensation
  FOR EACH ROW EXECUTE FUNCTION public.ec_direct_write_fields_guard();
CREATE TRIGGER rbp_field_edit_guard
  BEFORE INSERT OR UPDATE ON public.ec_personal_information
  FOR EACH ROW EXECUTE FUNCTION public.ec_direct_write_fields_guard();

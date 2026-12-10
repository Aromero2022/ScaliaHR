-- D66 (Phase 11 PR 5c, decisions 8, 9 and 10 of section (c)): the three
-- event_reason columns of EC point at the object «Motivo del evento» instead
-- of the event_reason picklist, and each EC table accepts only the reasons of
-- the events it records.
--
-- 1. picklist_field_bindings(), D65's one list of fields that store a code,
--    now says what the code points at: a picklist (target_kind 'picklist',
--    picklist_code) or the records of a foundation object (target_kind
--    'object', object_code), whose code column the field stores. The three
--    event_reason columns are object bindings to event_reason, with no legacy
--    picklist (their stored codes became reasons, 20261216000500). The event
--    of a reason is a picklist binding to ec_event. Stored EC codes do not
--    change.
-- 2. picklist_codes_check (write time), for an object binding: a new or
--    changed code must be a reason of the tenant, active and valid on the
--    record's date (23514 mdf.reference_not_valid, DETAIL the column, HINT the
--    object), read FOR SHARE as mdf_reference_valid does, so its deactivation
--    waits for the write and its in-use check then sees the record. For the
--    event_reason object, the reason's event must also be one the table
--    records (ec_event_reason_events(); 23514 ec.event_not_allowed, DETAIL the
--    column, HINT the event). An unchanged code is never checked again, as
--    D65 decided for picklist codes.
-- 3. The in-use rule (mdf_record_in_use, mdf_records_in_use): a record of an
--    object is also in use while a current row of a code binding stores its
--    code. A reason that a current EC record uses cannot be deactivated
--    (mdf_records_in_use_guard, 23514 mdf.record_in_use); only its validity
--    can end. mdf_records_in_use answers holders of the object's key at view
--    or edit.
-- 4. picklist_binding_current_sql reads "a current foundation record" from
--    the registry instead of naming legal_entities and locations, so
--    event_reasons (the event field) counts too.

-- ─── 1. The bindings ─────────────────────────────────────────────────────────

DROP FUNCTION public.picklist_field_bindings();

CREATE FUNCTION public.picklist_field_bindings()
RETURNS TABLE (table_name text, column_name text, target_kind text, picklist_code text, object_code text,
               legacy_picklist_code text)
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  VALUES
    ('ec_personal_information', 'gender',         'picklist', 'gender',         NULL,           'gender'),
    ('ec_personal_information', 'marital_status', 'picklist', 'marital_status', NULL,           'marital_status'),
    ('ec_personal_information', 'nationality',    'picklist', 'country',        NULL,           'nationality_legacy'),
    ('ec_personal_information', 'country',        'picklist', 'country',        NULL,           'country'),
    ('ec_personal_information', 'event_reason',   'object',   NULL,             'event_reason', NULL),
    ('ec_job_information',      'event_reason',   'object',   NULL,             'event_reason', NULL),
    ('ec_compensation',         'currency',       'picklist', 'currency',       NULL,           'currency'),
    ('ec_compensation',         'pay_group',      'picklist', 'pay_group',      NULL,           'pay_group'),
    ('ec_compensation',         'event_reason',   'object',   NULL,             'event_reason', NULL),
    ('skill_ontology',          'category',       'picklist', 'skill_category', NULL,           'skill_category'),
    ('legal_entities',          'country',        'picklist', 'country',        NULL,           'country'),
    ('locations',               'country',        'picklist', 'country',        NULL,           'country'),
    ('event_reasons',           'event',          'picklist', 'ec_event',       NULL,           NULL)
$$;

REVOKE ALL ON FUNCTION public.picklist_field_bindings() FROM PUBLIC, anon, authenticated, service_role, prisma_app;

COMMENT ON FUNCTION public.picklist_field_bindings() IS
  'D65 (PR 4b), D66 (PR 5c): the fields that store a code, what it points at (a picklist, or the code of a foundation object''s records), and where a picklist field''s legacy texts go.';

-- The events each EC table records (decision 10). HIRE, REHIRE and
-- TERMINATION have no form yet (Phase 14), but the table accepts them.
CREATE FUNCTION public.ec_event_reason_events()
RETURNS TABLE (table_name text, event text)
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  VALUES
    ('ec_job_information',      'HIRE'),
    ('ec_job_information',      'REHIRE'),
    ('ec_job_information',      'JOB_CHANGE'),
    ('ec_job_information',      'PROMOTION'),
    ('ec_job_information',      'TRANSFER'),
    ('ec_job_information',      'DATA_CHANGE'),
    ('ec_job_information',      'TERMINATION'),
    ('ec_compensation',         'HIRE'),
    ('ec_compensation',         'REHIRE'),
    ('ec_compensation',         'PAY_CHANGE'),
    ('ec_compensation',         'PROMOTION'),
    ('ec_compensation',         'JOB_CHANGE'),
    ('ec_compensation',         'DATA_CHANGE'),
    ('ec_personal_information', 'HIRE'),
    ('ec_personal_information', 'REHIRE'),
    ('ec_personal_information', 'DATA_CHANGE')
$$;

-- Only the SECURITY DEFINER triggers below read it; no role calls it.
REVOKE ALL ON FUNCTION public.ec_event_reason_events() FROM PUBLIC, anon, authenticated, service_role, prisma_app;

COMMENT ON FUNCTION public.ec_event_reason_events() IS
  'D66 (PR 5c, decision 10): the ec_event values whose reasons each EC table accepts in event_reason.';

-- "A current record" of a consuming table, on alias r: a foundation table is
-- any the registry lists as one.
CREATE OR REPLACE FUNCTION public.picklist_binding_current_sql(p_table text)
RETURNS text
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT CASE
    WHEN p_table = 'skill_ontology' THEN 'r.is_active'
    WHEN EXISTS (SELECT 1 FROM public.mdf_objects o WHERE o.table_name = p_table AND o.kind = 'foundation')
      THEN public.mdf_current_rows_sql('foundation')
    ELSE '(r.end_date IS NULL OR r.end_date > current_date)'
  END
$$;

-- ─── 2. The write-time check ─────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION public.picklist_codes_check()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_new        jsonb := to_jsonb(NEW);
  v_prev       jsonb;
  v_date       date;
  v_code       text;
  v_foundation boolean;
  v_event      text;
  v_found      boolean;
  b            record;
BEGIN
  IF public.rbp_writer_is_platform() THEN
    RETURN NEW;
  END IF;

  -- PR 4c (D65, point 4a): a writer that is not the platform and carries no
  -- tenant is refused.
  IF public.requesting_tenant_id() IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'picklist.no_tenant';
  END IF;

  -- A row for another tenant than the session's is not checked here: RLS
  -- refuses it (42501) after this trigger, and checking first would answer
  -- 23514 instead, telling the writer whether a code exists in that tenant.
  IF NEW.tenant_id IS DISTINCT FROM public.requesting_tenant_id() THEN
    RETURN NEW;
  END IF;

  v_foundation := EXISTS (
    SELECT 1 FROM public.mdf_objects o WHERE o.table_name = TG_TABLE_NAME AND o.kind = 'foundation'
  );

  IF TG_TABLE_NAME = 'skill_ontology' THEN
    v_date := current_date;
  ELSIF v_foundation THEN
    -- D66 (PR 5b): a foundation record, as mdf_reference_check dates it.
    v_date := CASE WHEN TG_OP = 'UPDATE'
                   THEN greatest((v_new ->> 'effective_start')::date, current_date)
                   ELSE (v_new ->> 'effective_start')::date END;
  ELSE
    v_date := (v_new ->> 'start_date')::date;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    v_prev := to_jsonb(OLD);
  ELSIF TG_TABLE_NAME <> 'skill_ontology' AND NOT v_foundation THEN
    EXECUTE format(
      'SELECT to_jsonb(r) FROM public.%I r
       WHERE r.tenant_id = $1 AND r.user_id = $2 AND r.start_date <= $3 AND r.id <> $4
       ORDER BY r.start_date DESC, r.created_at DESC
       LIMIT 1',
      TG_TABLE_NAME)
    INTO v_prev
    USING NEW.tenant_id, (v_new ->> 'user_id')::uuid, v_date, (v_new ->> 'id')::uuid;
  END IF;

  FOR b IN
    SELECT f.column_name, f.target_kind, f.picklist_code, f.object_code, o.table_name AS object_table,
           o.code_column
    FROM public.picklist_field_bindings() f
    LEFT JOIN public.mdf_objects o ON o.code = f.object_code
    WHERE f.table_name = TG_TABLE_NAME
  LOOP
    v_code := v_new ->> b.column_name;
    CONTINUE WHEN v_code IS NULL;
    CONTINUE WHEN v_prev IS NOT NULL AND (v_prev ->> b.column_name) IS NOT DISTINCT FROM v_code;

    IF b.target_kind = 'object' THEN
      -- FOR SHARE: the reason's deactivation waits for this write to commit,
      -- and its in-use check then sees the record (mdf_reference_valid's rule).
      EXECUTE format(
        'SELECT true, to_jsonb(r) ->> ''event'' FROM public.%I r
         WHERE r.tenant_id = $1 AND r.%I = $2 AND r.status = ''active''
           AND r.effective_start <= $3 AND (r.effective_end IS NULL OR $3 <= r.effective_end)
         FOR SHARE',
        b.object_table, b.code_column)
      INTO v_found, v_event
      USING NEW.tenant_id, v_code, v_date;
      IF v_found IS NULL THEN
        RAISE EXCEPTION USING
          ERRCODE = '23514',
          MESSAGE = 'mdf.reference_not_valid',
          DETAIL  = b.column_name,
          HINT    = b.object_code;
      END IF;
      IF b.object_code = 'event_reason' AND NOT EXISTS (
        SELECT 1 FROM public.ec_event_reason_events() e
        WHERE e.table_name = TG_TABLE_NAME AND e.event = v_event
      ) THEN
        RAISE EXCEPTION USING
          ERRCODE = '23514',
          MESSAGE = 'ec.event_not_allowed',
          DETAIL  = b.column_name,
          HINT    = coalesce(v_event, '');
      END IF;
      v_found := NULL;
      v_event := NULL;
      CONTINUE;
    END IF;

    -- FOR SHARE: a deactivation of this value, or of its whole picklist (PR 4c,
    -- picklists_in_use_guard), waits for this write to commit, and its in-use check then
    -- sees the record; a deactivation already under way makes this one wait and find the
    -- value or the picklist inactive. Neither commits around the other.
    PERFORM 1
    FROM public.picklists p
    JOIN public.picklist_values v ON v.tenant_id = p.tenant_id AND v.picklist_id = p.id
    WHERE p.tenant_id = NEW.tenant_id
      AND p.code = b.picklist_code
      AND p.status = 'active'
      AND v.external_code = v_code
      AND v.status = 'active'
      AND v.effective_start <= v_date
      AND (v.effective_end IS NULL OR v_date <= v.effective_end)
    FOR SHARE OF p, v;
    IF NOT FOUND THEN
      RAISE EXCEPTION USING
        ERRCODE = '23514',
        MESSAGE = 'picklist.code_not_offered',
        DETAIL  = b.column_name,
        HINT    = b.picklist_code;
    END IF;
  END LOOP;

  RETURN NEW;
END;
$$;

COMMENT ON FUNCTION public.picklist_codes_check() IS
  'D65 (PR 4b, 4c), D66 (PR 5b, 5c): refuses a new or changed picklist code that is not an active value valid on the record''s date (picklist.code_not_offered), a new or changed object code that is not an active record valid on that date (mdf.reference_not_valid), a reason whose event the table does not record (ec.event_not_allowed), and a writer without a tenant that is not the platform (42501 picklist.no_tenant); unchanged codes and the platform are not checked.';

CREATE TRIGGER picklist_codes_check
  BEFORE INSERT OR UPDATE ON public.event_reasons
  FOR EACH ROW EXECUTE FUNCTION public.picklist_codes_check();

-- ─── 3. The in-use rule with code bindings ──────────────────────────────────

CREATE OR REPLACE FUNCTION public.mdf_record_in_use(p_object_code text, p_tenant_id uuid, p_id uuid)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  c      record;
  v_hit  boolean;
  v_obj  public.mdf_objects;
  v_code text;
BEGIN
  FOR c IN SELECT * FROM public.mdf_record_consumers(p_object_code) LOOP
    EXECUTE format(
      'SELECT EXISTS (SELECT 1 FROM public.%I r WHERE r.tenant_id = $1 AND r.%I = $2 AND %s)',
      c.table_name, c.column_name, public.mdf_current_rows_sql(c.current_rows))
    INTO v_hit
    USING p_tenant_id, p_id;
    IF v_hit THEN
      RETURN true;
    END IF;
  END LOOP;
  -- D66 (PR 5c): the fields that store the record's code.
  IF EXISTS (SELECT 1 FROM public.picklist_field_bindings() f
             WHERE f.target_kind = 'object' AND f.object_code = p_object_code) THEN
    SELECT * INTO v_obj FROM public.mdf_objects o WHERE o.code = p_object_code;
    EXECUTE format('SELECT r.%I FROM public.%I r WHERE r.tenant_id = $1 AND r.id = $2',
                   v_obj.code_column, v_obj.table_name)
    INTO v_code
    USING p_tenant_id, p_id;
    -- No such record in the tenant: nothing can store its code.
    IF v_code IS NULL THEN
      RETURN false;
    END IF;
    FOR c IN
      SELECT f.table_name, f.column_name
      FROM public.picklist_field_bindings() f
      WHERE f.target_kind = 'object' AND f.object_code = p_object_code
    LOOP
      EXECUTE format(
        'SELECT EXISTS (SELECT 1 FROM public.%I r WHERE r.tenant_id = $1 AND r.%I = $2 AND %s)',
        c.table_name, c.column_name, public.picklist_binding_current_sql(c.table_name))
      INTO v_hit
      USING p_tenant_id, v_code;
      IF v_hit THEN
        RETURN true;
      END IF;
    END LOOP;
  END IF;
  RETURN false;
END;
$$;

CREATE OR REPLACE FUNCTION public.mdf_records_in_use(p_object_code text)
RETURNS SETOF uuid
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := public.requesting_tenant_id();
  v_obj    public.mdf_objects;
  c        record;
  v_part   uuid[];
  v_used   uuid[] := '{}';
  v_cpart  text[];
  v_codes  text[] := '{}';
BEGIN
  SELECT * INTO v_obj FROM public.mdf_objects o WHERE o.code = p_object_code AND o.kind = 'foundation';
  -- The page's own guard: the object's key at view or edit (rbp_has_permission matches the action exactly).
  IF v_tenant IS NULL OR v_obj.code IS NULL
     OR NOT (public.rbp_has_permission(v_obj.rbp_key, 'view')
             OR public.rbp_has_permission(v_obj.rbp_key, 'edit')) THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'mdf.in_use_forbidden';
  END IF;
  -- One query per consumer (the ids its current rows hold), not one per record.
  FOR c IN SELECT * FROM public.mdf_record_consumers(p_object_code) LOOP
    EXECUTE format(
      'SELECT array_agg(DISTINCT r.%I) FROM public.%I r WHERE r.tenant_id = $1 AND r.%I IS NOT NULL AND %s',
      c.column_name, c.table_name, c.column_name, public.mdf_current_rows_sql(c.current_rows))
    INTO v_part
    USING v_tenant;
    v_used := v_used || coalesce(v_part, '{}');
  END LOOP;
  -- D66 (PR 5c): and one per field that stores the record's code.
  FOR c IN
    SELECT f.table_name, f.column_name
    FROM public.picklist_field_bindings() f
    WHERE f.target_kind = 'object' AND f.object_code = p_object_code
  LOOP
    EXECUTE format(
      'SELECT array_agg(DISTINCT r.%I) FROM public.%I r WHERE r.tenant_id = $1 AND r.%I IS NOT NULL AND %s',
      c.column_name, c.table_name, c.column_name, public.picklist_binding_current_sql(c.table_name))
    INTO v_cpart
    USING v_tenant;
    v_codes := v_codes || coalesce(v_cpart, '{}');
  END LOOP;
  RETURN QUERY EXECUTE format(
    'SELECT r.id FROM public.%I r WHERE r.tenant_id = $1 AND r.status = ''active''
       AND (r.id = ANY ($2) OR r.%I = ANY ($3))',
    v_obj.table_name, v_obj.code_column)
  USING v_tenant, v_used, v_codes;
END;
$$;

REVOKE ALL ON FUNCTION public.mdf_record_in_use(text, uuid, uuid) FROM PUBLIC, anon, authenticated, service_role, prisma_app;
REVOKE ALL ON FUNCTION public.mdf_records_in_use(text) FROM PUBLIC, anon, authenticated, service_role, prisma_app;
GRANT EXECUTE ON FUNCTION public.mdf_records_in_use(text) TO authenticated, prisma_app;

COMMENT ON FUNCTION public.mdf_records_in_use(text) IS
  'D66 (PR 5b, 5c): the active records of a foundation object of the caller''s tenant that are in use (by id or by code); holders of the object''s key at view or edit only.';

-- ─── 4. The event of a reason in use ────────────────────────────────────────
-- Decision 10 holds for the stored data too: a reason that a current EC
-- record stores keeps an event that record's table records. Changing it to
-- one the table does not record is refused (23514 ec.event_in_use, DETAIL the
-- table, HINT the new event); a superseded record does not block. The EC
-- writer's FOR SHARE on the reason (picklist_codes_check) and this update's
-- row lock serialize the two.
CREATE FUNCTION public.event_reasons_event_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  c     record;
  v_hit boolean;
BEGIN
  IF NEW.event IS NOT DISTINCT FROM OLD.event THEN
    RETURN NEW;
  END IF;
  FOR c IN
    SELECT f.table_name, f.column_name
    FROM public.picklist_field_bindings() f
    WHERE f.target_kind = 'object' AND f.object_code = 'event_reason'
      AND NOT EXISTS (SELECT 1 FROM public.ec_event_reason_events() e
                      WHERE e.table_name = f.table_name AND e.event = NEW.event)
  LOOP
    EXECUTE format(
      'SELECT EXISTS (SELECT 1 FROM public.%I r WHERE r.tenant_id = $1 AND r.%I = $2 AND %s)',
      c.table_name, c.column_name, public.picklist_binding_current_sql(c.table_name))
    INTO v_hit
    USING NEW.tenant_id, NEW.code;
    IF v_hit THEN
      RAISE EXCEPTION USING
        ERRCODE = '23514',
        MESSAGE = 'ec.event_in_use',
        DETAIL  = c.table_name,
        HINT    = coalesce(NEW.event, '');
    END IF;
  END LOOP;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.event_reasons_event_guard() FROM PUBLIC, anon, authenticated, service_role, prisma_app;

COMMENT ON FUNCTION public.event_reasons_event_guard() IS
  'D66 (PR 5c, decision 10): refuses changing the event of a reason that a current EC record stores to one that record''s table does not record (23514 ec.event_in_use).';

CREATE TRIGGER event_reasons_event_guard
  BEFORE UPDATE OF event ON public.event_reasons
  FOR EACH ROW EXECUTE FUNCTION public.event_reasons_event_guard();

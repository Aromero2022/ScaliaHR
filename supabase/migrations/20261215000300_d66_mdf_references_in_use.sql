-- D66 (Phase 11, PR 5b): references to foundation records, and the in-use
-- rule.
--
-- 1. A new or changed reference must name a record that is active and valid
--    on the date it applies (D66, «The contract»):
--    - between foundation objects (mdf_fields of type object):
--      mdf_reference_check(), on INSERT and on UPDATE of the column, with
--      the record's effective_start on INSERT and the later of
--      effective_start and today on UPDATE;
--    - from an EC record (ec_job_information.department_id and location_id):
--      mdf_ec_reference_check(), with the record's start_date, only when the
--      reference differs from the person's record in effect on that date (on
--      INSERT) or from the row's previous value (on UPDATE), as
--      picklist_codes_check does for codes (D65);
--    - from an RBP criterion (permission_group_criteria): mdf_criteria_reference_check()
--      on INSERT (criteria are never edited, only soft-deleted), on today's date.
--    An unchanged reference is never checked again, so editing a department
--    whose legal entity was deactivated still works.
--    Every check locks the referenced row FOR SHARE: a deactivation of that
--    record (an UPDATE, which takes FOR NO KEY UPDATE) waits for the writer
--    to commit and then sees its row in the in-use check, or the writer waits
--    for the deactivation and finds the record inactive. A foreign key alone
--    takes FOR KEY SHARE, which does not conflict with the UPDATE of status.
--    The platform (migrations, the seed, scripts) is not checked; a writer
--    with no tenant is refused (42501); a row for another tenant is left to
--    RLS, which refuses it without saying whether the record exists there.
-- 2. The in-use rule (as D65's decision 12): an active record that is used
--    cannot be deactivated (23514 mdf.record_in_use, for every writer); only
--    its validity can end. «Used»:
--    - by a current EC record (end_date NULL or after today, which includes a
--      future-dated one, D65's definition);
--    - by a live dynamic-group criterion (the criterion and its group not
--      deleted);
--    - by an active, still valid record of another foundation object (from
--      mdf_fields);
--    - by a user who is active or on leave and not deleted (users.department_id,
--      D47's department).
--    The consumers outside the framework are listed in
--    mdf_external_references(); positions are not (no status yet: Position
--    Management, Phase 14). mdf_records_in_use() lets «Gestionar datos» warn
--    before the person saves.

-- ─── The consumers outside the framework ───────────────────────────────────

CREATE FUNCTION public.mdf_external_references()
RETURNS TABLE (object_code text, table_name text, column_name text, current_rows text)
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  VALUES
    ('department',   'ec_job_information',        'department_id',   'ec'),
    ('location',     'ec_job_information',        'location_id',     'ec'),
    ('department',   'permission_group_criteria', 'department_id',   'criterion'),
    ('location',     'permission_group_criteria', 'location_id',     'criterion'),
    ('legal_entity', 'permission_group_criteria', 'legal_entity_id', 'criterion'),
    ('department',   'users',                     'department_id',   'user')
$$;

REVOKE ALL ON FUNCTION public.mdf_external_references() FROM PUBLIC, anon, authenticated, service_role, prisma_app;

COMMENT ON FUNCTION public.mdf_external_references() IS
  'D66 (PR 5b): the tables outside the framework whose rows use a foundation record, and which rows count as current (ec, criterion, user).';

-- The predicate on alias r for "a current row" of a consumer.
CREATE FUNCTION public.mdf_current_rows_sql(p_kind text)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT CASE p_kind
    WHEN 'ec' THEN '(r.end_date IS NULL OR r.end_date > current_date)'
    WHEN 'criterion' THEN
      '(r.deleted_at IS NULL AND EXISTS (SELECT 1 FROM public.permission_groups g
         WHERE g.tenant_id = r.tenant_id AND g.id = r.group_id AND g.deleted_at IS NULL))'
    WHEN 'user' THEN '(r.status IN (''ACTIVE'', ''ON_LEAVE'') AND r.deleted_at IS NULL)'
    WHEN 'foundation' THEN '(r.status = ''active'' AND (r.effective_end IS NULL OR r.effective_end >= current_date))'
  END
$$;

REVOKE ALL ON FUNCTION public.mdf_current_rows_sql(text) FROM PUBLIC, anon, authenticated, service_role, prisma_app;

-- Every consumer of an object: the framework's own references and the external ones.
CREATE FUNCTION public.mdf_record_consumers(p_object_code text)
RETURNS TABLE (table_name text, column_name text, current_rows text)
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT o.table_name, f.column_name, 'foundation'
  FROM public.mdf_fields f
  JOIN public.mdf_objects o ON o.code = f.object_code
  WHERE f.data_type = 'object' AND f.ref_object_code = p_object_code AND o.kind = 'foundation'
  UNION ALL
  SELECT e.table_name, e.column_name, e.current_rows
  FROM public.mdf_external_references() e
  WHERE e.object_code = p_object_code
$$;

REVOKE ALL ON FUNCTION public.mdf_record_consumers(text) FROM PUBLIC, anon, authenticated, service_role, prisma_app;

-- ─── The in-use rule ───────────────────────────────────────────────────────

CREATE FUNCTION public.mdf_record_in_use(p_object_code text, p_tenant_id uuid, p_id uuid)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  c     record;
  v_hit boolean;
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
  RETURN false;
END;
$$;

REVOKE ALL ON FUNCTION public.mdf_record_in_use(text, uuid, uuid) FROM PUBLIC, anon, authenticated, service_role, prisma_app;

-- The guard stays VOLATILE (the default): its in-use query then takes a new
-- snapshot after the UPDATE waited for a writer's FOR SHARE lock, and sees
-- the row that writer committed (READ COMMITTED). A STABLE guard, or a
-- REPEATABLE READ transaction, would read the older snapshot instead.
CREATE FUNCTION public.mdf_records_in_use_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_object text;
BEGIN
  IF OLD.status = 'active' AND NEW.status = 'inactive' THEN
    SELECT o.code INTO v_object FROM public.mdf_objects o WHERE o.table_name = TG_TABLE_NAME;
    -- A table the registry does not list has no consumers to read: refused, never let through.
    IF v_object IS NULL THEN
      RAISE EXCEPTION 'mdf_records_in_use_guard: % is not in mdf_objects', TG_TABLE_NAME;
    END IF;
    IF public.mdf_record_in_use(v_object, NEW.tenant_id, NEW.id) THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'mdf.record_in_use';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.mdf_records_in_use_guard() FROM PUBLIC, anon, authenticated, service_role, prisma_app;

-- What «Gestionar datos» reads to warn: the active records of one object of
-- the caller's tenant that are in use. Only for holders of the object's key;
-- it says that a record is in use, never by whom.
CREATE FUNCTION public.mdf_records_in_use(p_object_code text)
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
BEGIN
  SELECT * INTO v_obj FROM public.mdf_objects o WHERE o.code = p_object_code AND o.kind = 'foundation';
  IF v_tenant IS NULL OR v_obj.code IS NULL
     OR NOT public.rbp_has_permission(v_obj.rbp_key, v_obj.rbp_action) THEN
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
  RETURN QUERY EXECUTE format(
    'SELECT r.id FROM public.%I r WHERE r.tenant_id = $1 AND r.status = ''active'' AND r.id = ANY ($2)',
    v_obj.table_name)
  USING v_tenant, v_used;
END;
$$;

REVOKE ALL ON FUNCTION public.mdf_records_in_use(text) FROM PUBLIC, anon, authenticated, service_role, prisma_app;
GRANT EXECUTE ON FUNCTION public.mdf_records_in_use(text) TO authenticated, prisma_app;

COMMENT ON FUNCTION public.mdf_records_in_use(text) IS
  'D66 (PR 5b): the active records of a foundation object of the caller''s tenant that are in use; holders of the object''s key only.';

-- ─── References between foundation objects ─────────────────────────────────

-- Shared by the three reference checks: is the record active and valid on
-- p_date? Locks it FOR SHARE (see the header).
CREATE FUNCTION public.mdf_reference_valid(p_table text, p_tenant_id uuid, p_id uuid, p_date date)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_found boolean;
BEGIN
  EXECUTE format(
    'SELECT true FROM public.%I r
     WHERE r.tenant_id = $1 AND r.id = $2 AND r.status = ''active''
       AND r.effective_start <= $3 AND (r.effective_end IS NULL OR $3 <= r.effective_end)
     FOR SHARE',
    p_table)
  INTO v_found
  USING p_tenant_id, p_id, p_date;
  RETURN coalesce(v_found, false);
END;
$$;

REVOKE ALL ON FUNCTION public.mdf_reference_valid(text, uuid, uuid, date) FROM PUBLIC, anon, authenticated, service_role, prisma_app;

-- The common preamble: true when the row must be checked.
-- p_refuse_no_tenant is false only where another trigger of the same table
-- already refuses a writer without a tenant (ec_job_information:
-- picklist_codes_check, picklist.no_tenant, D65 PR 4c); there the row is
-- skipped here and refused there.
CREATE FUNCTION public.mdf_checks_writer(p_tenant_id uuid, p_refuse_no_tenant boolean DEFAULT true)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SET search_path = ''
AS $$
BEGIN
  IF public.rbp_writer_is_platform() THEN
    RETURN false;
  END IF;
  IF public.requesting_tenant_id() IS NULL THEN
    IF NOT p_refuse_no_tenant THEN
      RETURN false;
    END IF;
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'mdf.no_tenant';
  END IF;
  -- Another tenant's row is RLS's to refuse (42501), not this check's (23514).
  RETURN p_tenant_id IS NOT DISTINCT FROM public.requesting_tenant_id();
END;
$$;

REVOKE ALL ON FUNCTION public.mdf_checks_writer(uuid, boolean) FROM PUBLIC, anon, authenticated, service_role, prisma_app;

CREATE FUNCTION public.mdf_reference_check()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_new  jsonb := to_jsonb(NEW);
  v_old  jsonb;
  v_date date;
  f      record;
  v_ref  uuid;
BEGIN
  IF NOT public.mdf_checks_writer(NEW.tenant_id) THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    v_old := to_jsonb(OLD);
    v_date := greatest(NEW.effective_start, current_date);
  ELSE
    v_date := NEW.effective_start;
  END IF;
  FOR f IN
    SELECT fl.field_code, fl.column_name, ro.table_name AS ref_table
    FROM public.mdf_objects o
    JOIN public.mdf_fields fl ON fl.object_code = o.code AND fl.data_type = 'object'
    JOIN public.mdf_objects ro ON ro.code = fl.ref_object_code
    WHERE o.table_name = TG_TABLE_NAME
  LOOP
    v_ref := (v_new ->> f.column_name)::uuid;
    CONTINUE WHEN v_ref IS NULL;
    CONTINUE WHEN v_old IS NOT NULL AND (v_old ->> f.column_name)::uuid IS NOT DISTINCT FROM v_ref;
    IF NOT public.mdf_reference_valid(f.ref_table, NEW.tenant_id, v_ref, v_date) THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'mdf.reference_not_valid', DETAIL = f.field_code;
    END IF;
  END LOOP;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.mdf_reference_check() FROM PUBLIC, anon, authenticated, service_role, prisma_app;

-- ─── From EC records and from RBP criteria ─────────────────────────────────

CREATE FUNCTION public.mdf_ec_reference_check()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_prev public.ec_job_information;
BEGIN
  IF NOT public.mdf_checks_writer(NEW.tenant_id, false) THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    v_prev := OLD;
  ELSE
    SELECT r.* INTO v_prev
    FROM public.ec_job_information r
    WHERE r.tenant_id = NEW.tenant_id AND r.user_id = NEW.user_id AND r.start_date <= NEW.start_date
      AND r.id <> NEW.id
    ORDER BY r.start_date DESC, r.created_at DESC
    LIMIT 1;
  END IF;
  IF NEW.department_id IS NOT NULL AND NEW.department_id IS DISTINCT FROM v_prev.department_id
     AND NOT public.mdf_reference_valid('departments', NEW.tenant_id, NEW.department_id, NEW.start_date) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'mdf.reference_not_valid', DETAIL = 'department_id';
  END IF;
  IF NEW.location_id IS NOT NULL AND NEW.location_id IS DISTINCT FROM v_prev.location_id
     AND NOT public.mdf_reference_valid('locations', NEW.tenant_id, NEW.location_id, NEW.start_date) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'mdf.reference_not_valid', DETAIL = 'location_id';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.mdf_ec_reference_check() FROM PUBLIC, anon, authenticated, service_role, prisma_app;

CREATE FUNCTION public.mdf_criteria_reference_check()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF NOT public.mdf_checks_writer(NEW.tenant_id) THEN
    RETURN NEW;
  END IF;
  IF NEW.department_id IS NOT NULL
     AND NOT public.mdf_reference_valid('departments', NEW.tenant_id, NEW.department_id, current_date) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'mdf.reference_not_valid', DETAIL = 'department_id';
  END IF;
  IF NEW.location_id IS NOT NULL
     AND NOT public.mdf_reference_valid('locations', NEW.tenant_id, NEW.location_id, current_date) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'mdf.reference_not_valid', DETAIL = 'location_id';
  END IF;
  IF NEW.legal_entity_id IS NOT NULL
     AND NOT public.mdf_reference_valid('legal_entities', NEW.tenant_id, NEW.legal_entity_id, current_date) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'mdf.reference_not_valid', DETAIL = 'legal_entity_id';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.mdf_criteria_reference_check() FROM PUBLIC, anon, authenticated, service_role, prisma_app;

-- ─── Triggers ──────────────────────────────────────────────────────────────

DO $$
DECLARE
  o record;
BEGIN
  FOR o IN SELECT table_name FROM public.mdf_objects WHERE kind = 'foundation' LOOP
    EXECUTE format('CREATE TRIGGER %1$s_mdf_in_use BEFORE UPDATE OF status ON public.%1$I
                    FOR EACH ROW EXECUTE FUNCTION public.mdf_records_in_use_guard()', o.table_name);
  END LOOP;
  -- The reference check where an object has reference fields.
  FOR o IN
    SELECT o2.table_name, string_agg(format('%I', f.column_name), ', ' ORDER BY f.sort_order) AS cols
    FROM public.mdf_objects o2
    JOIN public.mdf_fields f ON f.object_code = o2.code AND f.data_type = 'object'
    WHERE o2.kind = 'foundation'
    GROUP BY o2.table_name
  LOOP
    EXECUTE format('CREATE TRIGGER %1$s_mdf_references BEFORE INSERT OR UPDATE OF %2$s ON public.%1$I
                    FOR EACH ROW EXECUTE FUNCTION public.mdf_reference_check()', o.table_name, o.cols);
  END LOOP;
END $$;

CREATE TRIGGER ec_job_information_mdf_references
  BEFORE INSERT OR UPDATE OF department_id, location_id ON public.ec_job_information
  FOR EACH ROW EXECUTE FUNCTION public.mdf_ec_reference_check();

CREATE TRIGGER permission_group_criteria_mdf_references
  BEFORE INSERT ON public.permission_group_criteria
  FOR EACH ROW EXECUTE FUNCTION public.mdf_criteria_reference_check();

-- D66 (Phase 11, PR 5b): the country of a legal entity and of a location is
-- a code of the `country` picklist (D66 (b); the stored values are ISO).
--
-- The two fields join picklist_field_bindings(), D65's one list of consuming
-- fields, so the same rules hold for them as for the EC fields:
-- - picklist_codes_check (write time): a new or changed code must be an
--   active value valid on the record's date. For a foundation record that
--   date is its effective_start on INSERT and the later of effective_start and
--   today on UPDATE (as mdf_reference_check); the previous value is OLD's.
-- - the in-use rule (picklist_value_in_use, picklist_values_in_use,
--   picklists_in_use_guard): a value that a current record holds cannot be
--   deactivated. A current foundation record is an active one whose validity
--   has not ended (mdf_current_rows_sql('foundation')).
-- The three in-use functions read "current" from picklist_binding_current_sql()
-- instead of repeating the CASE; their logic does not change otherwise.
--
-- Any stored country that is not a value of `country` becomes an inactive
-- legacy value (picklists_absorb_legacy, D65's decision 7); stored rows are
-- not touched.

CREATE OR REPLACE FUNCTION public.picklist_field_bindings()
RETURNS TABLE (table_name text, column_name text, picklist_code text, legacy_picklist_code text)
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  VALUES
    ('ec_personal_information', 'gender',         'gender',         'gender'),
    ('ec_personal_information', 'marital_status', 'marital_status', 'marital_status'),
    ('ec_personal_information', 'nationality',    'country',        'nationality_legacy'),
    ('ec_personal_information', 'country',        'country',        'country'),
    ('ec_personal_information', 'event_reason',   'event_reason',   'event_reason'),
    ('ec_job_information',      'event_reason',   'event_reason',   'event_reason'),
    ('ec_compensation',         'currency',       'currency',       'currency'),
    ('ec_compensation',         'pay_group',      'pay_group',      'pay_group'),
    ('ec_compensation',         'event_reason',   'event_reason',   'event_reason'),
    ('skill_ontology',          'category',       'skill_category', 'skill_category'),
    ('legal_entities',          'country',        'country',        'country'),
    ('locations',               'country',        'country',        'country')
$$;

-- "A current record" of a consuming table, on alias r.
CREATE FUNCTION public.picklist_binding_current_sql(p_table text)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT CASE
    WHEN p_table = 'skill_ontology' THEN 'r.is_active'
    WHEN p_table IN ('legal_entities', 'locations') THEN public.mdf_current_rows_sql('foundation')
    ELSE '(r.end_date IS NULL OR r.end_date > current_date)'
  END
$$;

REVOKE ALL ON FUNCTION public.picklist_binding_current_sql(text) FROM PUBLIC, anon, authenticated, service_role, prisma_app;

CREATE OR REPLACE FUNCTION public.picklist_value_in_use(p_tenant_id uuid, p_picklist_code text, p_code text)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  b     record;
  v_hit boolean;
BEGIN
  FOR b IN
    SELECT f.table_name, f.column_name
    FROM public.picklist_field_bindings() f
    WHERE p_picklist_code IN (f.picklist_code, f.legacy_picklist_code)
  LOOP
    EXECUTE format(
      'SELECT EXISTS (SELECT 1 FROM public.%I r WHERE r.tenant_id = $1 AND r.%I = $2 AND %s)',
      b.table_name, b.column_name, public.picklist_binding_current_sql(b.table_name))
    INTO v_hit
    USING p_tenant_id, p_code;
    IF v_hit THEN
      RETURN true;
    END IF;
  END LOOP;
  RETURN false;
END;
$$;

CREATE OR REPLACE FUNCTION public.picklist_values_in_use(p_picklist_id uuid)
RETURNS SETOF uuid
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := public.requesting_tenant_id();
  v_list   text;
  b        record;
  v_part   text[];
  v_used   text[] := '{}';
BEGIN
  -- The page's own guard: view or edit (rbp_has_permission matches the action exactly).
  IF v_tenant IS NULL
     OR NOT (public.rbp_has_permission('admin.manage_picklists', 'view')
             OR public.rbp_has_permission('admin.manage_picklists', 'edit')) THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'picklist.in_use_forbidden';
  END IF;
  SELECT p.code INTO v_list FROM public.picklists p WHERE p.tenant_id = v_tenant AND p.id = p_picklist_id;
  IF v_list IS NULL THEN
    RETURN;
  END IF;
  -- One query per consuming field (the codes its current records hold), not one per value:
  -- country has 249 values and four fields. Same "current" as picklist_value_in_use.
  FOR b IN
    SELECT f.table_name, f.column_name
    FROM public.picklist_field_bindings() f
    WHERE v_list IN (f.picklist_code, f.legacy_picklist_code)
  LOOP
    EXECUTE format(
      'SELECT array_agg(DISTINCT r.%I) FROM public.%I r WHERE r.tenant_id = $1 AND r.%I IS NOT NULL AND %s',
      b.column_name, b.table_name, b.column_name, public.picklist_binding_current_sql(b.table_name))
    INTO v_part
    USING v_tenant;
    v_used := v_used || coalesce(v_part, '{}');
  END LOOP;
  RETURN QUERY
    SELECT v.id
    FROM public.picklist_values v
    WHERE v.tenant_id = v_tenant AND v.picklist_id = p_picklist_id AND v.status = 'active'
      AND v.external_code = ANY (v_used);
END;
$$;

CREATE OR REPLACE FUNCTION public.picklists_in_use_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  b     record;
  v_hit boolean;
BEGIN
  IF OLD.status = 'active' AND NEW.status = 'inactive' AND NOT NEW.is_system THEN
    PERFORM 1
    FROM public.picklist_values pv
    WHERE pv.tenant_id = NEW.tenant_id AND pv.picklist_id = NEW.id AND pv.status = 'active'
    ORDER BY pv.id
    FOR SHARE;
    -- One query per consuming field, not one per value (picklist_value_in_use's
    -- "uses" and "current", set-based as picklist_values_in_use reads them).
    FOR b IN
      SELECT f.table_name, f.column_name
      FROM public.picklist_field_bindings() f
      WHERE NEW.code IN (f.picklist_code, f.legacy_picklist_code)
    LOOP
      EXECUTE format(
        'SELECT EXISTS (
           SELECT 1 FROM public.%I r
           JOIN public.picklist_values pv
             ON pv.tenant_id = r.tenant_id AND pv.picklist_id = $2 AND pv.status = ''active''
            AND pv.external_code = r.%I
           WHERE r.tenant_id = $1 AND %s)',
        b.table_name, b.column_name, public.picklist_binding_current_sql(b.table_name))
      INTO v_hit
      USING NEW.tenant_id, NEW.id;
      IF v_hit THEN
        RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'picklist.value_in_use';
      END IF;
    END LOOP;
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.picklist_codes_check()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_new  jsonb := to_jsonb(NEW);
  v_prev jsonb;
  v_date date;
  v_code text;
  b      record;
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

  IF TG_TABLE_NAME = 'skill_ontology' THEN
    v_date := current_date;
  ELSIF TG_TABLE_NAME IN ('legal_entities', 'locations') THEN
    -- D66 (PR 5b): a foundation record, as mdf_reference_check dates it.
    v_date := CASE WHEN TG_OP = 'UPDATE'
                   THEN greatest((v_new ->> 'effective_start')::date, current_date)
                   ELSE (v_new ->> 'effective_start')::date END;
  ELSE
    v_date := (v_new ->> 'start_date')::date;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    v_prev := to_jsonb(OLD);
  ELSIF TG_TABLE_NAME NOT IN ('skill_ontology', 'legal_entities', 'locations') THEN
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
    SELECT f.column_name, f.picklist_code
    FROM public.picklist_field_bindings() f
    WHERE f.table_name = TG_TABLE_NAME
  LOOP
    v_code := v_new ->> b.column_name;
    CONTINUE WHEN v_code IS NULL;
    CONTINUE WHEN v_prev IS NOT NULL AND (v_prev ->> b.column_name) IS NOT DISTINCT FROM v_code;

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
  'D65 (PR 4b, 4c), D66 (PR 5b): refuses a new or changed picklist code that is not an active value valid on the record''s date (picklist.code_not_offered), and a writer without a tenant that is not the platform (42501 picklist.no_tenant); unchanged codes and the platform are not checked.';

CREATE TRIGGER picklist_codes_check
  BEFORE INSERT OR UPDATE ON public.legal_entities
  FOR EACH ROW EXECUTE FUNCTION public.picklist_codes_check();

CREATE TRIGGER picklist_codes_check
  BEFORE INSERT OR UPDATE ON public.locations
  FOR EACH ROW EXECUTE FUNCTION public.picklist_codes_check();

DO $$
DECLARE
  v_tenant uuid;
BEGIN
  FOR v_tenant IN SELECT id FROM public.tenants ORDER BY id LOOP
    PERFORM public.picklists_absorb_legacy(v_tenant);
  END LOOP;
END;
$$;

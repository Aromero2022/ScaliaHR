-- D65 (Phase 11, PR 4b): the in-use rule (decision 12).
--
-- A value that a current record uses cannot be deactivated: only its
-- validity can be ended (effective_end), so the records that hold it stay
-- valid until that date. "Uses": a consuming field (picklist_field_bindings())
-- holds its code, through the field's picklist or, for nationality, through
-- nationality_legacy. "Current": an EC record not yet ended (end_date NULL or
-- after today, which includes a future-dated one), or an active skill.
--
-- The database refuses it (picklist.value_in_use, for every writer), and the
-- Picklist Center asks picklist_values_in_use() to warn before the person
-- saves.

CREATE FUNCTION public.picklist_value_in_use(p_tenant_id uuid, p_picklist_code text, p_code text)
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
      b.table_name, b.column_name,
      CASE WHEN b.table_name = 'skill_ontology' THEN 'r.is_active'
           ELSE '(r.end_date IS NULL OR r.end_date > current_date)' END)
    INTO v_hit
    USING p_tenant_id, p_code;
    IF v_hit THEN
      RETURN true;
    END IF;
  END LOOP;
  RETURN false;
END;
$$;

REVOKE ALL ON FUNCTION public.picklist_value_in_use(uuid, text, text) FROM PUBLIC, anon, authenticated, service_role, prisma_app;

CREATE FUNCTION public.picklist_values_in_use_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_list text;
BEGIN
  IF OLD.status = 'active' AND NEW.status = 'inactive' THEN
    SELECT p.code INTO v_list
    FROM public.picklists p
    WHERE p.tenant_id = NEW.tenant_id AND p.id = NEW.picklist_id;
    IF public.picklist_value_in_use(NEW.tenant_id, v_list, NEW.external_code) THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'picklist.value_in_use';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.picklist_values_in_use_guard() FROM PUBLIC, anon, authenticated, service_role, prisma_app;

CREATE TRIGGER picklist_values_in_use_guard
  BEFORE UPDATE OF status ON public.picklist_values
  FOR EACH ROW EXECUTE FUNCTION public.picklist_values_in_use_guard();

-- What the Picklist Center reads to warn: the active values of one picklist of
-- the caller's tenant that a current record uses. Only for those who hold
-- admin.manage_picklists (view or edit); it says that a code is in use, never
-- by whom.
CREATE FUNCTION public.picklist_values_in_use(p_picklist_id uuid)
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
  -- country has 249 values and two fields. Same "current" as picklist_value_in_use.
  FOR b IN
    SELECT f.table_name, f.column_name
    FROM public.picklist_field_bindings() f
    WHERE v_list IN (f.picklist_code, f.legacy_picklist_code)
  LOOP
    EXECUTE format(
      'SELECT array_agg(DISTINCT r.%I) FROM public.%I r WHERE r.tenant_id = $1 AND r.%I IS NOT NULL AND %s',
      b.column_name, b.table_name, b.column_name,
      CASE WHEN b.table_name = 'skill_ontology' THEN 'r.is_active'
           ELSE '(r.end_date IS NULL OR r.end_date > current_date)' END)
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

REVOKE ALL ON FUNCTION public.picklist_values_in_use(uuid) FROM PUBLIC, anon, authenticated, service_role, prisma_app;
GRANT EXECUTE ON FUNCTION public.picklist_values_in_use(uuid) TO authenticated, prisma_app;

COMMENT ON FUNCTION public.picklist_values_in_use(uuid) IS
  'D65 (PR 4b, decision 12): the active values of a picklist of the caller''s tenant that a current record uses; admin.manage_picklists (view or edit) only.';

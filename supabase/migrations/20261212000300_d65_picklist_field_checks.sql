-- D65 (Phase 11, PR 4b): the write path checks the code.
--
-- A consuming column cannot carry an FK (a code is unique per picklist, not
-- per table), so a BEFORE INSERT OR UPDATE trigger on each consuming table
-- checks each of its picklist fields (picklist_field_bindings()):
--
-- * only a new or changed code is checked; an unchanged one never is, so a
--   value deactivated (or a legacy text) already stored stays valid. On an
--   UPDATE "unchanged" means equal to OLD; on an INSERT into an EC table
--   (insert_effective_record writes each change as a new row) it means equal
--   to the employee's record in effect on its start date (the latest one
--   starting on or before it), so saving a record that keeps «Mexicana» is
--   valid, and choosing another value is checked;
-- * a code is valid when it is a value of the field's picklist, active and
--   valid on the record's date: start_date for EC, today for skill_ontology;
-- * NULL is no value and is not checked; a blank text is checked (and
--   refused) like any other;
-- * the refusal is SQLSTATE 23514 with the message picklist.code_not_offered,
--   the column in DETAIL and the picklist in HINT; the app translates it.
--
-- The platform (migrations, seed.sql, the superuser connection: the same
-- rbp_writer_is_platform() as the 4a guards) is not checked: it writes the
-- seed's legacy data and the test fixtures, and could switch triggers off
-- anyway. Every app path (the Data API as authenticated, prisma_app) is,
-- for the session's own tenant: a row for another tenant is left to RLS, so
-- the refusal stays 42501 and says nothing of that tenant's picklists.
--
-- skill_ontology.category's CHECK goes once the trigger is in place, below.

CREATE FUNCTION public.picklist_codes_check()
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

  -- A row for another tenant than the session's is not checked here: RLS
  -- refuses it (42501) after this trigger, and checking first would answer
  -- 23514 instead, telling the writer whether a code exists in that tenant.
  IF NEW.tenant_id IS DISTINCT FROM public.requesting_tenant_id() THEN
    RETURN NEW;
  END IF;

  IF TG_TABLE_NAME = 'skill_ontology' THEN
    v_date := current_date;
  ELSE
    v_date := (v_new ->> 'start_date')::date;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    v_prev := to_jsonb(OLD);
  ELSIF TG_TABLE_NAME <> 'skill_ontology' THEN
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

    -- FOR SHARE: a deactivation of this value waits for this write to commit, and its in-use
    -- check (picklist_values_in_use_guard) then sees the record; a deactivation already under
    -- way makes this one wait and find the value inactive. Neither commits around the other.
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
    FOR SHARE OF v;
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

REVOKE ALL ON FUNCTION public.picklist_codes_check() FROM PUBLIC, anon, authenticated, service_role, prisma_app;

COMMENT ON FUNCTION public.picklist_codes_check() IS
  'D65 (PR 4b): refuses a new or changed picklist code that is not an active value valid on the record''s date (picklist.code_not_offered); unchanged codes and the platform are not checked.';

CREATE TRIGGER picklist_codes_check
  BEFORE INSERT OR UPDATE ON public.ec_personal_information
  FOR EACH ROW EXECUTE FUNCTION public.picklist_codes_check();

CREATE TRIGGER picklist_codes_check
  BEFORE INSERT OR UPDATE ON public.ec_job_information
  FOR EACH ROW EXECUTE FUNCTION public.picklist_codes_check();

CREATE TRIGGER picklist_codes_check
  BEFORE INSERT OR UPDATE ON public.ec_compensation
  FOR EACH ROW EXECUTE FUNCTION public.picklist_codes_check();

CREATE TRIGGER picklist_codes_check
  BEFORE INSERT OR UPDATE ON public.skill_ontology
  FOR EACH ROW EXECUTE FUNCTION public.picklist_codes_check();

-- The trigger now holds what the CHECK held (and a tenant can relabel the
-- categories); the three codes are locked values of skill_category.
ALTER TABLE public.skill_ontology DROP CONSTRAINT skill_ontology_category_chk;

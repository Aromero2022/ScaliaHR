-- D65 (Phase 11, PR 4c, point 4b): a whole picklist cannot be deactivated
-- while one of its values is in use.
--
-- The rule and the error are the values' (decision 12, PR 4b): an active
-- value that a current record uses (picklist_value_in_use()) keeps its
-- picklist active too, with 23514 picklist.value_in_use, for every writer.
-- Deactivating the picklist is deactivating, at once, every value it offers,
-- so the same values count: its active ones. A value already inactive (a
-- legacy code that records still hold) is not offered by the picklist
-- anyway, and does not count, as it does not for a value's own deactivation.
--
-- A system picklist is left to its CHECK (picklists_system_active): it can
-- never be deactivated, and this trigger, which runs before the CHECK, would
-- otherwise answer value_in_use for it.
--
-- Its values are locked FOR SHARE first: a value being reactivated or
-- created waits, or this waits for it. picklist_codes_check locks the
-- picklist row FOR SHARE (PR 4c), so an EC write choosing one of its values
-- and this deactivation never commit around each other.

CREATE FUNCTION public.picklists_in_use_guard()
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
        b.table_name, b.column_name,
        CASE WHEN b.table_name = 'skill_ontology' THEN 'r.is_active'
             ELSE '(r.end_date IS NULL OR r.end_date > current_date)' END)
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

REVOKE ALL ON FUNCTION public.picklists_in_use_guard() FROM PUBLIC, anon, authenticated, service_role, prisma_app;

COMMENT ON FUNCTION public.picklists_in_use_guard() IS
  'D65 (PR 4c, decision 12): refuses deactivating a customer picklist while one of its active values is in use (23514 picklist.value_in_use), for every writer.';

CREATE TRIGGER picklists_in_use_guard
  BEFORE UPDATE OF status ON public.picklists
  FOR EACH ROW EXECUTE FUNCTION public.picklists_in_use_guard();

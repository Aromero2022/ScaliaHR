-- D66 (Phase 11 PR 5e, «The contract» and section (d)): a field the tenant
-- makes required in its published configuration is required by the
-- database too, on every foundation object and every EC element, because a
-- write can skip the app (insert_effective_record takes jsonb from any
-- caller of the Data API; question 12).
--
-- mdf_required_fields_check(), BEFORE INSERT OR UPDATE on each such table
-- (attached below by a loop over the registry when this migration runs; an
-- object a later migration adds needs that migration to attach it, and
-- mdf-config.test.ts, «every foundation object and EC element carries the
-- required-field trigger», fails until it does):
-- - It reads the tenant's published version of the table's object (the
--   configuration is not effective dated: a back-dated record and the import
--   are checked against the version published when they are saved, decision
--   5). With no published version, the platform's base rules apply alone.
-- - It checks only the fields the tenant made required (required AND NOT
--   base_required): what the column or the platform requires is already
--   refused by the column, the CHECKs and the app.
-- - Empty is NULL or a text that is blank after btrim (spaces; the app's
--   check, with JavaScript's trim(), also refuses other white space).
-- - On INSERT every such field must be filled. On UPDATE only a field the
--   UPDATE changes is checked: closing an EC record (its end_date) and editing
--   another field of a record saved before the field became required keep
--   working. The app is stricter: its forms require the field on every save.
-- - The platform writer (seed, migrations, scripts) is not checked, and a row
--   for another tenant than the session's is left to RLS (42501), so this
--   check never answers first with what another tenant's configuration says.
-- - The right to erasure comes first: anonymize_user() (an ARCO
--   cancellation) marks the person anonymized in users before it clears their
--   EC records, so an UPDATE of an anonymized person's record is not checked.
--   users is written only by the platform and SECURITY DEFINER functions (PR
--   5a), so no session can set that mark to skip the check.
-- Refusal: 23514 mdf.field_required, DETAIL the field codes (comma
-- separated, in the registry's order), HINT the object's code.

CREATE FUNCTION public.mdf_required_fields_check()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_new     jsonb := to_jsonb(NEW);
  v_old     jsonb;
  v_object  text;
  v_missing text;
BEGIN
  IF public.rbp_writer_is_platform() THEN
    RETURN NEW;
  END IF;
  IF NEW.tenant_id IS DISTINCT FROM public.requesting_tenant_id() THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    v_old := to_jsonb(OLD);
  END IF;

  SELECT o.code, string_agg(f.field_code, ',' ORDER BY f.sort_order, f.field_code)
  INTO v_object, v_missing
  FROM public.mdf_objects o
  JOIN public.mdf_config_versions v
    ON v.tenant_id = NEW.tenant_id AND v.object_code = o.code AND v.status = 'published'
  JOIN public.mdf_field_config c
    ON c.tenant_id = v.tenant_id AND c.version_id = v.id AND c.required
  JOIN public.mdf_fields f
    ON f.object_code = c.object_code AND f.field_code = c.field_code AND NOT f.base_required
  WHERE o.table_name = TG_TABLE_NAME
    AND nullif(btrim(v_new ->> f.column_name), '') IS NULL
    AND (v_old IS NULL OR (v_old -> f.column_name) IS DISTINCT FROM (v_new -> f.column_name))
  GROUP BY o.code;

  IF v_missing IS NOT NULL THEN
    IF TG_OP = 'UPDATE' AND v_new ? 'user_id' AND EXISTS (
      SELECT 1 FROM public.users u
      WHERE u.id = (v_new ->> 'user_id')::uuid AND u.tenant_id = NEW.tenant_id AND u.is_anonymized
    ) THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'mdf.field_required', DETAIL = v_missing, HINT = v_object;
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.mdf_required_fields_check() FROM PUBLIC, anon, authenticated, service_role, prisma_app;

COMMENT ON FUNCTION public.mdf_required_fields_check() IS
  'D66 (PR 5e): refuses a write that leaves empty a field the tenant made required in its published configuration (23514 mdf.field_required, DETAIL the field codes, HINT the object).';

DO $$
DECLARE
  o record;
BEGIN
  FOR o IN SELECT table_name FROM public.mdf_objects WHERE kind IN ('foundation', 'element') ORDER BY table_name LOOP
    EXECUTE format('CREATE TRIGGER %1$s_mdf_required BEFORE INSERT OR UPDATE ON public.%1$I
                    FOR EACH ROW EXECUTE FUNCTION public.mdf_required_fields_check()', o.table_name);
  END LOOP;
END $$;

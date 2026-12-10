-- D66 (Phase 11, PR 5d): the in-use rule and the reference checks of
-- 20261215000300 for the job structures.
--
-- «Used», for a job structure record (an active one cannot be deactivated,
-- 23514 mdf.record_in_use; only its validity can end):
-- - between the three objects, from mdf_fields: a family by an active, valid
--   role; a role by an active, valid classification;
-- - a classification by a current EC record (ec_job_information.job_classification_id,
--   end_date NULL or after today);
-- - a role by its requirements in job_role_skills (TIH/JPB). A requirement
--   has no status, validity or soft delete, so every row counts
--   (current_rows 'always'): a role with requirements can only end its
--   validity;
-- - by a dynamic-group criterion: permission_group_criteria has no column
--   that names a job structure today (department, location, position, legal
--   entity, has_direct_reports), so none counts; mdf-registry.test.ts fails
--   when a foreign key into a foundation table is not one of these consumers,
--   so a criterion on a job structure cannot arrive without its line here.
-- positions.job_classification_id is not a consumer (positions has no status
-- yet: Position Management, Phase 14), nor is the legacy
-- job_informations.job_classification_id (closed to anon and authenticated,
-- D47, and written or read by no code of the app).
--
-- A new or changed reference must name an active record valid on the date
-- it applies, locked FOR SHARE (mdf_reference_valid), so a deactivation that
-- runs at the same time waits and then sees the new row, or the writer waits
-- and finds the record inactive:
-- - ec_job_information.job_classification_id, with the record's start_date,
--   only when it differs from the person's record in effect (mdf_ec_reference_check);
-- - job_role_skills.job_role_id, on today's date, on INSERT and when it changes
--   (mdf_job_role_skills_reference_check). TIH writes requirements as
--   authenticated through the Data API (tih.job_requirements); the platform
--   (the seed) is not checked.
-- The uuid foreign keys do not change.

CREATE OR REPLACE FUNCTION public.mdf_external_references()
RETURNS TABLE (object_code text, table_name text, column_name text, current_rows text)
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  VALUES
    ('department',         'ec_job_information',        'department_id',         'ec'),
    ('location',           'ec_job_information',        'location_id',           'ec'),
    ('job_classification', 'ec_job_information',        'job_classification_id', 'ec'),
    ('department',         'permission_group_criteria', 'department_id',         'criterion'),
    ('location',           'permission_group_criteria', 'location_id',           'criterion'),
    ('legal_entity',       'permission_group_criteria', 'legal_entity_id',       'criterion'),
    ('department',         'users',                     'department_id',         'user'),
    ('job_role',           'job_role_skills',           'job_role_id',           'always')
$$;

REVOKE ALL ON FUNCTION public.mdf_external_references() FROM PUBLIC, anon, authenticated, service_role, prisma_app;

COMMENT ON FUNCTION public.mdf_external_references() IS
  'D66 (PR 5b, 5d): the tables outside the framework whose rows use a foundation record, and which rows count as current (ec, criterion, user, always).';

-- The predicate on alias r for "a current row" of a consumer; 'always': every
-- row (a table with no status, validity or soft delete).
CREATE OR REPLACE FUNCTION public.mdf_current_rows_sql(p_kind text)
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
    WHEN 'always' THEN 'true'
  END
$$;

REVOKE ALL ON FUNCTION public.mdf_current_rows_sql(text) FROM PUBLIC, anon, authenticated, service_role, prisma_app;

-- 20261215000300's check, with the classification.
CREATE OR REPLACE FUNCTION public.mdf_ec_reference_check()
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
  IF NEW.job_classification_id IS NOT NULL AND NEW.job_classification_id IS DISTINCT FROM v_prev.job_classification_id
     AND NOT public.mdf_reference_valid('job_classifications', NEW.tenant_id, NEW.job_classification_id, NEW.start_date) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'mdf.reference_not_valid', DETAIL = 'job_classification_id';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.mdf_ec_reference_check() FROM PUBLIC, anon, authenticated, service_role, prisma_app;

DROP TRIGGER ec_job_information_mdf_references ON public.ec_job_information;
CREATE TRIGGER ec_job_information_mdf_references
  BEFORE INSERT OR UPDATE OF department_id, location_id, job_classification_id ON public.ec_job_information
  FOR EACH ROW EXECUTE FUNCTION public.mdf_ec_reference_check();

-- A requirement names an active role valid today.
CREATE FUNCTION public.mdf_job_role_skills_reference_check()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF NOT public.mdf_checks_writer(NEW.tenant_id) THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.job_role_id IS NOT DISTINCT FROM OLD.job_role_id THEN
    RETURN NEW;
  END IF;
  IF NOT public.mdf_reference_valid('job_roles', NEW.tenant_id, NEW.job_role_id, current_date) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'mdf.reference_not_valid', DETAIL = 'job_role_id';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.mdf_job_role_skills_reference_check() FROM PUBLIC, anon, authenticated, service_role, prisma_app;

CREATE TRIGGER job_role_skills_mdf_references
  BEFORE INSERT OR UPDATE OF job_role_id ON public.job_role_skills
  FOR EACH ROW EXECUTE FUNCTION public.mdf_job_role_skills_reference_check();

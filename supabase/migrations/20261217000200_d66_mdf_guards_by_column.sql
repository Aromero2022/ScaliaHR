-- D66 (Phase 11 PR 5d): the foundation guards of 20261215000200 read the
-- record's code and name through the columns the registry names
-- (mdf_objects.code_column, name_column), so the job structures keep theirs
-- (family_code, role_code, job_code; title on job_classifications) and no
-- reader, embed or Prisma model changes (D66 (b)).
--
-- The column comes to the trigger as its argument: a trigger created without
-- one (the five objects of 5b and 5c) keeps reading code and name directly,
-- with no extra work per row; the job structures' triggers name their column
-- (20261217000300), and the catalog test checks every trigger's argument
-- against the registry. Same functions, same SECURITY DEFINER and empty
-- search_path, same REVOKEs; only the column they read changes.

CREATE OR REPLACE FUNCTION public.mdf_foundation_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.id IS DISTINCT FROM OLD.id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
       OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
      RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'mdf.identity_frozen';
    END IF;
    -- The code: the column the trigger names (TG_ARGV[0]), or code.
    IF TG_NARGS = 0 THEN
      IF NEW.code IS DISTINCT FROM OLD.code THEN
        RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'mdf.identity_frozen';
      END IF;
    ELSIF (pg_catalog.to_jsonb(NEW) -> TG_ARGV[0]) IS DISTINCT FROM (pg_catalog.to_jsonb(OLD) -> TG_ARGV[0]) THEN
      RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'mdf.identity_frozen';
    END IF;
  END IF;
  NEW.updated_at := now();
  NEW.updated_by := CASE WHEN public.rbp_writer_is_platform() THEN NULL ELSE public.current_app_user_id() END;
  RETURN NEW;
END;
$$;

-- name ↔ es-MX label, as in 20261215000200; the name column is the
-- trigger's argument (TG_ARGV[0]) or name.
CREATE OR REPLACE FUNCTION public.mdf_name_to_label()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_labels text;
  v_new    text;
  v_old    text;
BEGIN
  SELECT o.labels_table INTO v_labels FROM public.mdf_objects o WHERE o.table_name = TG_TABLE_NAME;
  IF TG_NARGS = 0 THEN
    v_new := NEW.name;
    IF TG_OP = 'UPDATE' THEN
      v_old := OLD.name;
    END IF;
  ELSE
    v_new := pg_catalog.to_jsonb(NEW) ->> TG_ARGV[0];
    IF TG_OP = 'UPDATE' THEN
      v_old := pg_catalog.to_jsonb(OLD) ->> TG_ARGV[0];
    END IF;
  END IF;
  IF TG_OP = 'INSERT' THEN
    EXECUTE format('INSERT INTO public.%I (tenant_id, record_id, locale, label) VALUES ($1, $2, ''es-MX'', $3)', v_labels)
      USING NEW.tenant_id, NEW.id, v_new;
  ELSIF v_new IS DISTINCT FROM v_old THEN
    EXECUTE format('UPDATE public.%I SET label = $3
                    WHERE tenant_id = $1 AND record_id = $2 AND locale = ''es-MX'' AND label IS DISTINCT FROM $3', v_labels)
      USING NEW.tenant_id, NEW.id, v_new;
  END IF;
  RETURN NULL;
END;
$$;

-- The es-MX label writes the record's name column: the trigger's argument
-- (the base table's name column) or name.
CREATE OR REPLACE FUNCTION public.mdf_label_to_name()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_base text;
  v_name text := CASE WHEN TG_NARGS = 0 THEN 'name' ELSE TG_ARGV[0] END;
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.label IS NOT DISTINCT FROM OLD.label THEN
    RETURN NULL;
  END IF;
  SELECT o.table_name INTO v_base FROM public.mdf_objects o WHERE o.labels_table = TG_TABLE_NAME;
  IF NEW.locale = 'es-MX' THEN
    -- A name that already matches means the change came from the name, which already touched the record.
    EXECUTE format('UPDATE public.%1$I SET %2$I = $3 WHERE tenant_id = $1 AND id = $2 AND %2$I IS DISTINCT FROM $3',
                   v_base, v_name)
      USING NEW.tenant_id, NEW.record_id, NEW.label;
  ELSE
    -- The name does not change: touching the row runs mdf_foundation_guard,
    -- which sets updated_at and updated_by.
    EXECUTE format('UPDATE public.%I SET updated_at = now() WHERE tenant_id = $1 AND id = $2', v_base)
      USING NEW.tenant_id, NEW.record_id;
  END IF;
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.mdf_foundation_guard() FROM PUBLIC, anon, authenticated, service_role, prisma_app;
REVOKE ALL ON FUNCTION public.mdf_name_to_label() FROM PUBLIC, anon, authenticated, service_role, prisma_app;
REVOKE ALL ON FUNCTION public.mdf_label_to_name() FROM PUBLIC, anon, authenticated, service_role, prisma_app;

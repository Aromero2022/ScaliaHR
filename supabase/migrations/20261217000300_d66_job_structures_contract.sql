-- D66 (Phase 11, PR 5d): the foundation contract of 20261215000200 on the
-- job structures: job family (job_families), job role (job_roles) and job
-- classification (job_classifications).
--
-- 1. Every existing value is checked first against the new rules (code,
--    name, pay grade); the migration stops and names the rows rather than
--    changing data.
-- 2. status (active | inactive), the validity window (effective_start NOT
--    NULL, effective_end NULL, end ≥ start) and updated_by. Existing rows are
--    active and valid from 1900-01-01 (D66 (b)); a new row starts today
--    unless it says otherwise.
-- 3. Labels per locale in <object>_labels (es-MX, en-US), backfilled with the
--    es-MX label from the current name (title for a classification), which
--    stays on the table as the es-MX label's mirror.
-- 4. The registry: the three objects and their fields, with the key
--    ec.manage_job_structure (edit; 20261217000100). The code and name
--    columns keep their names (family_code, role_code, job_code; title), as
--    D66 (b) says, so Prisma, D45's embeds and every reader stay as they are;
--    the guards read them through their triggers' argument (20261217000200).
--    pay_grade stays free text, now at most 64 characters, until a Pay Grade
--    object exists.
-- 5. The contract's triggers: identity frozen, name ↔ es-MX label, the
--    in-use rule and the reference check between the three objects
--    (20261215000300).
-- 6. Privileges written out: 5a's table-level INSERT and UPDATE of
--    prisma_app become column lists (never UPDATE on id, tenant_id, the code,
--    the name, timestamps or updated_by); anon and authenticated keep only
--    SELECT; a RESTRICTIVE USING (false) DELETE policy for every writer; 5a's
--    rbp_insert and rbp_update policies move from ec.manage_org_structure to
--    the registry's key, on the records and on their labels.
--
-- The uuid foreign keys (job_roles.job_family_id, job_classifications.job_role_id,
-- job_role_skills, ec_job_information, positions) do not change; their
-- ON DELETE actions stay unused (no DELETE). The three tables already have
-- UNIQUE (tenant_id, id) and composite FKs. positions stays out (Phase 14).

-- ─── 1. Existing data against the new rules ────────────────────────────────

DO $$
DECLARE
  v_bad text;
BEGIN
  SELECT string_agg(format('%s %s', t, id), ', ') INTO v_bad FROM (
    SELECT 'job_families' AS t, id, family_code AS code, name FROM public.job_families
    UNION ALL SELECT 'job_roles', id, role_code, name FROM public.job_roles
    UNION ALL SELECT 'job_classifications', id, job_code, title FROM public.job_classifications
  ) r
  WHERE NOT (char_length(r.code) BETWEEN 1 AND 64 AND btrim(r.code) = r.code AND r.code !~ '[[:cntrl:]]')
     OR NOT (char_length(r.name) BETWEEN 1 AND 200 AND btrim(r.name) <> '' AND r.name !~ '[[:cntrl:]]');
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'D66: codes or names outside the contract: %', v_bad;
  END IF;

  SELECT string_agg(id::text, ', ') INTO v_bad FROM public.job_classifications
  WHERE char_length(pay_grade) > 64;
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'D66: job_classifications.pay_grade over 64 characters: %', v_bad;
  END IF;
END $$;

-- ─── 2. Contract columns ───────────────────────────────────────────────────

DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT * FROM (VALUES
      ('job_families',        'family_code', 'name'),
      ('job_roles',           'role_code',   'name'),
      ('job_classifications', 'job_code',    'title')
    ) AS v(tbl, code_col, name_col)
  LOOP
    EXECUTE format('ALTER TABLE public.%1$I
      ADD COLUMN status text NOT NULL DEFAULT ''active'',
      ADD COLUMN effective_start date NOT NULL DEFAULT DATE ''1900-01-01'',
      ADD COLUMN effective_end date,
      ADD COLUMN updated_by uuid,
      ADD CONSTRAINT %1$s_status_check CHECK (status IN (''active'', ''inactive'')),
      ADD CONSTRAINT %1$s_validity_check CHECK (effective_end IS NULL OR effective_end >= effective_start),
      ADD CONSTRAINT %1$s_code_check CHECK (
        char_length(%2$I) BETWEEN 1 AND 64 AND btrim(%2$I) = %2$I AND %2$I !~ ''[[:cntrl:]]''),
      ADD CONSTRAINT %1$s_name_check CHECK (
        char_length(%3$I) BETWEEN 1 AND 200 AND btrim(%3$I) <> '''' AND %3$I !~ ''[[:cntrl:]]''),
      ADD CONSTRAINT %1$s_updated_by_fkey FOREIGN KEY (tenant_id, updated_by)
        REFERENCES public.users(tenant_id, id)', r.tbl, r.code_col, r.name_col);
    -- Existing rows are valid since 1900-01-01; a new one from the day it is created.
    EXECUTE format('ALTER TABLE public.%I ALTER COLUMN effective_start SET DEFAULT current_date', r.tbl);
    EXECUTE format('CREATE INDEX idx_%1$s_updated_by ON public.%1$I (tenant_id, updated_by)', r.tbl);
  END LOOP;
END $$;

-- The length the registry declares (mdf_fields.max_length).
ALTER TABLE public.job_classifications
  ADD CONSTRAINT job_classifications_pay_grade_length CHECK (char_length(pay_grade) <= 64);

-- ─── 3. Labels ─────────────────────────────────────────────────────────────

DO $$
DECLARE
  o record;
BEGIN
  FOR o IN
    SELECT * FROM (VALUES
      ('job_families',        'job_family_labels',         'name'),
      ('job_roles',           'job_role_labels',           'name'),
      ('job_classifications', 'job_classification_labels', 'title')
    ) AS v(base, labels, name_col)
  LOOP
    EXECUTE format('CREATE TABLE public.%1$I (
        tenant_id  uuid        NOT NULL,
        record_id  uuid        NOT NULL,
        locale     text        NOT NULL,
        label      text        NOT NULL,
        updated_at timestamptz NOT NULL DEFAULT now(),
        updated_by uuid,
        PRIMARY KEY (tenant_id, record_id, locale),
        CONSTRAINT %1$s_record_fkey FOREIGN KEY (tenant_id, record_id)
          REFERENCES public.%2$I(tenant_id, id) ON DELETE CASCADE,
        CONSTRAINT %1$s_updated_by_fkey FOREIGN KEY (tenant_id, updated_by)
          REFERENCES public.users(tenant_id, id),
        CONSTRAINT %1$s_locale_check CHECK (locale IN (''es-MX'', ''en-US'')),
        CONSTRAINT %1$s_label_check CHECK (
          char_length(label) BETWEEN 1 AND 200 AND btrim(label) <> '''' AND label !~ ''[[:cntrl:]]'')
      )', o.labels, o.base);
    EXECUTE format('CREATE INDEX idx_%1$s_updated_by ON public.%1$I (tenant_id, updated_by)', o.labels);
    EXECUTE format('COMMENT ON TABLE public.%I IS %L', o.labels,
      format('D66: the name of a %s record per locale; es-MX is required and mirrored in %s.%s.', o.base, o.base, o.name_col));
    -- Backfill: the es-MX label is the current name (D66 (b)).
    EXECUTE format('INSERT INTO public.%I (tenant_id, record_id, locale, label)
                    SELECT tenant_id, id, ''es-MX'', %I FROM public.%I', o.labels, o.name_col, o.base);
  END LOOP;
END $$;

-- ─── 4. The registry ───────────────────────────────────────────────────────

INSERT INTO public.mdf_objects
  (code, kind, table_name, labels_table, code_column, name_column, module, rbp_key, rbp_action,
   effective_dating, transportable, label_key, sort_order)
VALUES
  ('job_family',         'foundation', 'job_families',        'job_family_labels',         'family_code', 'name',  'ec',
   'ec.manage_job_structure', 'edit', 'window', true, 'job_family',         60),
  ('job_role',           'foundation', 'job_roles',           'job_role_labels',           'role_code',   'name',  'ec',
   'ec.manage_job_structure', 'edit', 'window', true, 'job_role',           70),
  ('job_classification', 'foundation', 'job_classifications', 'job_classification_labels', 'job_code',    'title', 'ec',
   'ec.manage_job_structure', 'edit', 'window', true, 'job_classification', 80);

INSERT INTO public.mdf_fields
  (object_code, field_code, column_name, data_type, base_required, updatable, sensitive,
   picklist_code, ref_object_code, min_length, max_length, text_format, sort_order)
VALUES
  ('job_role',           'job_family', 'job_family_id', 'object', true,  true, false, NULL, 'job_family', NULL, NULL, NULL, 10),
  ('job_classification', 'job_role',   'job_role_id',   'object', true,  true, false, NULL, 'job_role',   NULL, NULL, NULL, 10),
  ('job_classification', 'pay_grade',  'pay_grade',     'text',   false, true, false, NULL, NULL,         NULL, 64,   NULL, 20);

-- ─── 5. The contract's triggers ────────────────────────────────────────────
-- The guards get the code and name columns as their argument (20261217000200).

DO $$
DECLARE
  o record;
  code_arg text;
  name_arg text;
BEGIN
  FOR o IN
    SELECT table_name, labels_table, code_column, name_column
    FROM public.mdf_objects
    WHERE code IN ('job_family', 'job_role', 'job_classification')
  LOOP
    -- An argument only where the column is not the default (code, name), as
    -- the PR 5b and 5c objects have none.
    code_arg := CASE WHEN o.code_column = 'code' THEN '' ELSE quote_literal(o.code_column) END;
    name_arg := CASE WHEN o.name_column = 'name' THEN '' ELSE quote_literal(o.name_column) END;
    EXECUTE format('CREATE TRIGGER %1$s_mdf_guard BEFORE INSERT OR UPDATE ON public.%1$I
                    FOR EACH ROW EXECUTE FUNCTION public.mdf_foundation_guard(%2$s)', o.table_name, code_arg);
    EXECUTE format('CREATE TRIGGER %1$s_mdf_name AFTER INSERT OR UPDATE OF %2$I ON public.%1$I
                    FOR EACH ROW EXECUTE FUNCTION public.mdf_name_to_label(%3$s)', o.table_name, o.name_column, name_arg);
    EXECUTE format('CREATE TRIGGER %1$s_mdf_guard BEFORE INSERT OR UPDATE ON public.%1$I
                    FOR EACH ROW EXECUTE FUNCTION public.mdf_labels_guard()', o.labels_table);
    EXECUTE format('CREATE TRIGGER %1$s_mdf_name AFTER INSERT OR UPDATE OF label ON public.%1$I
                    FOR EACH ROW EXECUTE FUNCTION public.mdf_label_to_name(%2$s)', o.labels_table, name_arg);
    EXECUTE format('CREATE TRIGGER %1$s_mdf_in_use BEFORE UPDATE OF status ON public.%1$I
                    FOR EACH ROW EXECUTE FUNCTION public.mdf_records_in_use_guard()', o.table_name);
  END LOOP;
END $$;

-- A role names its family and a classification its role: active and valid on
-- the date the record applies (mdf_reference_check, 20261215000300).
CREATE TRIGGER job_roles_mdf_references
  BEFORE INSERT OR UPDATE OF job_family_id ON public.job_roles
  FOR EACH ROW EXECUTE FUNCTION public.mdf_reference_check();
CREATE TRIGGER job_classifications_mdf_references
  BEFORE INSERT OR UPDATE OF job_role_id ON public.job_classifications
  FOR EACH ROW EXECUTE FUNCTION public.mdf_reference_check();

-- ─── 6. RLS and privileges ─────────────────────────────────────────────────

DROP POLICY IF EXISTS job_families_rbp_insert ON public.job_families;
DROP POLICY IF EXISTS job_families_rbp_update ON public.job_families;
DROP POLICY IF EXISTS job_roles_rbp_insert ON public.job_roles;
DROP POLICY IF EXISTS job_roles_rbp_update ON public.job_roles;
DROP POLICY IF EXISTS job_classifications_rbp_insert ON public.job_classifications;
DROP POLICY IF EXISTS job_classifications_rbp_update ON public.job_classifications;

-- The key is the registry's (rbp_key, rbp_action), not repeated here.
DO $$
DECLARE
  o public.mdf_objects;
  t text;
BEGIN
  FOR o IN
    SELECT * FROM public.mdf_objects WHERE code IN ('job_family', 'job_role', 'job_classification')
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', o.table_name);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', o.table_name);
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', o.labels_table);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', o.labels_table);

    -- Writes only by prisma_app, by column (below); 5a's table-level grant goes.
    EXECUTE format('REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.%I FROM PUBLIC, anon, authenticated, service_role, prisma_app',
                   o.table_name);
    EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC, anon, authenticated, service_role, prisma_app', o.labels_table);
    EXECUTE format('GRANT SELECT ON public.%I TO authenticated, prisma_app, service_role', o.labels_table);

    -- The three have had one for authenticated only (D46); every writer now.
    EXECUTE format('DROP POLICY IF EXISTS no_hard_delete_authenticated ON public.%I', o.table_name);

    EXECUTE format('CREATE POLICY %1$s_select ON public.%1$I FOR SELECT TO authenticated, prisma_app
                    USING (tenant_id = (SELECT public.requesting_tenant_id()))', o.labels_table);
    FOREACH t IN ARRAY ARRAY[o.table_name, o.labels_table] LOOP
      EXECUTE format('CREATE POLICY %1$s_rbp_insert ON public.%1$I FOR INSERT TO prisma_app
                      WITH CHECK (tenant_id = (SELECT public.requesting_tenant_id())
                                  AND (SELECT public.rbp_has_permission(%2$L, %3$L))
                                  AND (SELECT public.requesting_aal2()))', t, o.rbp_key, o.rbp_action);
      EXECUTE format('CREATE POLICY %1$s_rbp_update ON public.%1$I FOR UPDATE TO prisma_app
                      USING (tenant_id = (SELECT public.requesting_tenant_id())
                             AND (SELECT public.rbp_has_permission(%2$L, %3$L))
                             AND (SELECT public.requesting_aal2()))
                      WITH CHECK (tenant_id = (SELECT public.requesting_tenant_id())
                                  AND (SELECT public.rbp_has_permission(%2$L, %3$L))
                                  AND (SELECT public.requesting_aal2()))', t, o.rbp_key, o.rbp_action);
      EXECUTE format('CREATE POLICY no_hard_delete_authenticated ON public.%I
                      AS RESTRICTIVE FOR DELETE TO authenticated, prisma_app, service_role USING (false)', t);
    END LOOP;

    EXECUTE format('GRANT INSERT (tenant_id, record_id, locale, label) ON public.%I TO prisma_app', o.labels_table);
    EXECUTE format('GRANT UPDATE (label) ON public.%I TO prisma_app', o.labels_table);
  END LOOP;
END $$;

-- The columns prisma_app writes. Never UPDATE on id, tenant_id, the code, the
-- name (the es-MX label's mirror), created_at, updated_at or updated_by.
GRANT INSERT (tenant_id, family_code, name, status, effective_start, effective_end)
  ON public.job_families TO prisma_app;
GRANT UPDATE (status, effective_start, effective_end)
  ON public.job_families TO prisma_app;

GRANT INSERT (tenant_id, role_code, name, job_family_id, status, effective_start, effective_end)
  ON public.job_roles TO prisma_app;
GRANT UPDATE (job_family_id, status, effective_start, effective_end)
  ON public.job_roles TO prisma_app;

GRANT INSERT (tenant_id, job_code, title, pay_grade, job_role_id, status, effective_start, effective_end)
  ON public.job_classifications TO prisma_app;
GRANT UPDATE (pay_grade, job_role_id, status, effective_start, effective_end)
  ON public.job_classifications TO prisma_app;

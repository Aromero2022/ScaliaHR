-- D66 (Phase 11, PR 5b): the foundation contract on the organization's
-- objects (legal entity, business unit, location, department).
--
-- 1. Every existing value is checked first against the new rules (code,
--    label, lengths, time zone); the migration stops and names the rows
--    rather than changing data.
-- 2. Departments without a code get D-0001, D-0002… per tenant, in name
--    order (then created_at, id: a stable order), skipping codes already
--    taken (question 7); then code is NOT NULL on the four tables.
-- 3. status (active | inactive), the validity window (effective_start NOT
--    NULL, effective_end NULL, end ≥ start) and updated_by. Existing rows are
--    active and valid from 1900-01-01 (D66 (b)); a new row starts today
--    unless it says otherwise.
-- 4. Labels per locale in <object>_labels (es-MX, en-US). name stays on the
--    table as a mirror of the es-MX label, so every reader of name (D45's
--    embeds, the group criteria, the dashboard) keeps working: inserting a
--    record creates its es-MX label from name, and changing the es-MX label
--    changes name. prisma_app inserts name but never updates it.
-- 5. Guards (SECURITY DEFINER, empty search_path): the code, id, tenant and
--    created_at never change, not even for the platform; updated_at and
--    updated_by are stamped from the session; a department's parent cannot
--    make a cycle; a location's time zone is an IANA name.
-- 6. Privileges written out: the 5a table-level INSERT and UPDATE of
--    prisma_app become column lists (no UPDATE on id, tenant_id, code, name,
--    timestamps or updated_by); anon and authenticated keep only SELECT; a
--    RESTRICTIVE USING (false) DELETE policy and no DELETE grant. The 5a
--    policies (key ec.manage_org_structure edit and AAL2) stay, and are
--    copied to the labels tables.
--
-- The uuid foreign keys from EC (ec_job_information), positions, users and
-- RBP (permission_group_criteria) do not change. The four tables already
-- have UNIQUE (tenant_id, id) and composite FKs (20261027070000).

-- ─── 1. Existing data against the new rules ────────────────────────────────

DO $$
DECLARE
  v_bad text;
BEGIN
  SELECT string_agg(format('%s %s', t, id), ', ') INTO v_bad FROM (
    SELECT 'legal_entities' AS t, id, code, name FROM public.legal_entities
    UNION ALL SELECT 'business_units', id, code, name FROM public.business_units
    UNION ALL SELECT 'locations', id, code, name FROM public.locations
    UNION ALL SELECT 'departments', id, code, name FROM public.departments
  ) r
  WHERE (r.code IS NOT NULL AND NOT (char_length(r.code) BETWEEN 1 AND 64 AND btrim(r.code) = r.code
                                     AND r.code <> '' AND r.code !~ '[[:cntrl:]]'))
     OR NOT (char_length(r.name) BETWEEN 1 AND 200 AND btrim(r.name) <> '' AND r.name !~ '[[:cntrl:]]');
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'D66: codes or names outside the contract: %', v_bad;
  END IF;

  SELECT string_agg(id::text, ', ') INTO v_bad FROM public.legal_entities
  WHERE rfc IS NOT NULL AND NOT (char_length(rfc) BETWEEN 12 AND 13);
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'D66: legal_entities.rfc outside 12..13 characters: %', v_bad;
  END IF;

  SELECT string_agg(id::text, ', ') INTO v_bad FROM public.locations
  WHERE char_length(address) > 300 OR char_length(city) > 120 OR char_length(state) > 120
     OR char_length(postal_code) > 10 OR char_length(timezone) > 64
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_timezone_names z WHERE z.name = timezone);
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'D66: locations outside the contract (lengths or time zone): %', v_bad;
  END IF;

  SELECT string_agg(id::text, ', ') INTO v_bad FROM public.departments
  WHERE char_length(cost_center) > 64 OR parent_id = id;
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'D66: departments outside the contract (cost_center or self parent): %', v_bad;
  END IF;
END $$;

-- ─── 2. Department codes ───────────────────────────────────────────────────

CREATE FUNCTION public.mdf_department_code_backfill()
RETURNS integer
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  r      record;
  v_n    integer;
  v_code text;
  v_last uuid;
  v_done integer := 0;
BEGIN
  FOR r IN
    SELECT d.id, d.tenant_id
    FROM public.departments d
    WHERE d.code IS NULL
    ORDER BY d.tenant_id, d.name, d.created_at, d.id
  LOOP
    IF v_last IS DISTINCT FROM r.tenant_id THEN
      v_n := 0;
      v_last := r.tenant_id;
    END IF;
    LOOP
      v_n := v_n + 1;
      v_code := 'D-' || lpad(v_n::text, 4, '0');
      EXIT WHEN NOT EXISTS (
        SELECT 1 FROM public.departments x WHERE x.tenant_id = r.tenant_id AND x.code = v_code
      );
    END LOOP;
    UPDATE public.departments SET code = v_code WHERE id = r.id;
    v_done := v_done + 1;
  END LOOP;
  RETURN v_done;
END;
$$;

REVOKE ALL ON FUNCTION public.mdf_department_code_backfill() FROM PUBLIC, anon, authenticated, service_role, prisma_app;

COMMENT ON FUNCTION public.mdf_department_code_backfill() IS
  'D66 (PR 5b, question 7): gives every department without a code D-0001, D-0002… per tenant in name order (then created_at, id), skipping codes already taken. Platform only.';

SELECT public.mdf_department_code_backfill();

ALTER TABLE public.departments ALTER COLUMN code SET NOT NULL;

-- ─── 3. Contract columns ───────────────────────────────────────────────────

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['legal_entities', 'business_units', 'locations', 'departments'] LOOP
    EXECUTE format('ALTER TABLE public.%1$I
      ADD COLUMN status text NOT NULL DEFAULT ''active'',
      ADD COLUMN effective_start date NOT NULL DEFAULT DATE ''1900-01-01'',
      ADD COLUMN effective_end date,
      ADD COLUMN updated_by uuid,
      ADD CONSTRAINT %1$s_status_check CHECK (status IN (''active'', ''inactive'')),
      ADD CONSTRAINT %1$s_validity_check CHECK (effective_end IS NULL OR effective_end >= effective_start),
      ADD CONSTRAINT %1$s_code_check CHECK (
        char_length(code) BETWEEN 1 AND 64 AND btrim(code) = code AND code !~ ''[[:cntrl:]]''),
      ADD CONSTRAINT %1$s_name_check CHECK (
        char_length(name) BETWEEN 1 AND 200 AND btrim(name) <> '''' AND name !~ ''[[:cntrl:]]''),
      ADD CONSTRAINT %1$s_updated_by_fkey FOREIGN KEY (tenant_id, updated_by)
        REFERENCES public.users(tenant_id, id)', t);
    -- Existing rows are valid since 1900-01-01; a new one from the day it is created.
    EXECUTE format('ALTER TABLE public.%I ALTER COLUMN effective_start SET DEFAULT current_date', t);
    EXECUTE format('CREATE INDEX idx_%1$s_updated_by ON public.%1$I (tenant_id, updated_by)', t);
  END LOOP;
END $$;

-- The lengths the registry declares (mdf_fields.min_length, max_length).
ALTER TABLE public.legal_entities
  ADD CONSTRAINT legal_entities_rfc_length CHECK (char_length(rfc) BETWEEN 12 AND 13);
ALTER TABLE public.locations
  ADD CONSTRAINT locations_address_length CHECK (char_length(address) <= 300),
  ADD CONSTRAINT locations_city_length CHECK (char_length(city) <= 120),
  ADD CONSTRAINT locations_state_length CHECK (char_length(state) <= 120),
  ADD CONSTRAINT locations_postal_code_length CHECK (char_length(postal_code) <= 10),
  ADD CONSTRAINT locations_timezone_length CHECK (char_length(timezone) <= 64);
ALTER TABLE public.departments
  ADD CONSTRAINT departments_cost_center_length CHECK (char_length(cost_center) <= 64),
  ADD CONSTRAINT departments_parent_not_self CHECK (parent_id IS DISTINCT FROM id);

-- ─── 4. Labels ─────────────────────────────────────────────────────────────

DO $$
DECLARE
  o record;
BEGIN
  FOR o IN
    SELECT * FROM (VALUES
      ('legal_entities', 'legal_entity_labels'),
      ('business_units', 'business_unit_labels'),
      ('locations',      'location_labels'),
      ('departments',    'department_labels')
    ) AS v(base, labels)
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
      format('D66: the name of a %s record per locale; es-MX is required and mirrored in %s.name.', o.base, o.base));
    -- Backfill: the es-MX label is the current name (D66 (b)).
    EXECUTE format('INSERT INTO public.%I (tenant_id, record_id, locale, label)
                    SELECT tenant_id, id, ''es-MX'', name FROM public.%I', o.labels, o.base);
  END LOOP;
END $$;

-- ─── 5. Guards ─────────────────────────────────────────────────────────────

-- The record: identity frozen for every writer (the code is the record's
-- external identity in CSV and transport, D58); updated_at and updated_by
-- from the session.
CREATE FUNCTION public.mdf_foundation_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.id IS DISTINCT FROM OLD.id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
       OR NEW.code IS DISTINCT FROM OLD.code OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
      RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'mdf.identity_frozen';
    END IF;
  END IF;
  NEW.updated_at := now();
  NEW.updated_by := CASE WHEN public.rbp_writer_is_platform() THEN NULL ELSE public.current_app_user_id() END;
  RETURN NEW;
END;
$$;

-- A label: what it belongs to and its locale never change.
CREATE FUNCTION public.mdf_labels_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.record_id IS DISTINCT FROM OLD.record_id
       OR NEW.locale IS DISTINCT FROM OLD.locale THEN
      RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'mdf.label_identity_frozen';
    END IF;
  END IF;
  NEW.updated_at := now();
  NEW.updated_by := CASE WHEN public.rbp_writer_is_platform() THEN NULL ELSE public.current_app_user_id() END;
  RETURN NEW;
END;
$$;

-- name ↔ es-MX label. A new record gets its es-MX label from name, so no
-- record ever lacks one (labels are never deleted and their locale never
-- changes). A changed es-MX label changes name; a changed name (the
-- platform's: prisma_app holds no UPDATE on name) changes the label. Each
-- side writes only when the other differs, so the pair settles in one step.
-- A new or changed label in another locale touches the record, so its
-- updated_at (the version an editor saw) moves with every label: an edit made
-- on an older version is refused, whichever label changed since.
CREATE FUNCTION public.mdf_name_to_label()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_labels text;
BEGIN
  SELECT o.labels_table INTO v_labels FROM public.mdf_objects o WHERE o.table_name = TG_TABLE_NAME;
  IF TG_OP = 'INSERT' THEN
    EXECUTE format('INSERT INTO public.%I (tenant_id, record_id, locale, label) VALUES ($1, $2, ''es-MX'', $3)', v_labels)
      USING NEW.tenant_id, NEW.id, NEW.name;
  ELSIF NEW.name IS DISTINCT FROM OLD.name THEN
    EXECUTE format('UPDATE public.%I SET label = $3
                    WHERE tenant_id = $1 AND record_id = $2 AND locale = ''es-MX'' AND label IS DISTINCT FROM $3', v_labels)
      USING NEW.tenant_id, NEW.id, NEW.name;
  END IF;
  RETURN NULL;
END;
$$;

CREATE FUNCTION public.mdf_label_to_name()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_base text;
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.label IS NOT DISTINCT FROM OLD.label THEN
    RETURN NULL;
  END IF;
  SELECT o.table_name INTO v_base FROM public.mdf_objects o WHERE o.labels_table = TG_TABLE_NAME;
  IF NEW.locale = 'es-MX' THEN
    -- A name that already matches means the change came from the name, which already touched the record.
    EXECUTE format('UPDATE public.%I SET name = $3 WHERE tenant_id = $1 AND id = $2 AND name IS DISTINCT FROM $3', v_base)
      USING NEW.tenant_id, NEW.record_id, NEW.label;
  ELSE
    -- No column changes: mdf_foundation_guard sets updated_at and updated_by.
    EXECUTE format('UPDATE public.%I SET updated_at = now() WHERE tenant_id = $1 AND id = $2', v_base)
      USING NEW.tenant_id, NEW.record_id;
  END IF;
  RETURN NULL;
END;
$$;

-- A department's parent: never itself (CHECK) and never one of its own
-- descendants. Re-parents of one tenant are serialized by an advisory lock
-- (class 6601), so two concurrent changes cannot close a cycle between them.
CREATE FUNCTION public.mdf_department_cycle_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF NEW.parent_id IS NOT NULL AND NEW.parent_id IS DISTINCT FROM OLD.parent_id THEN
    PERFORM pg_catalog.pg_advisory_xact_lock(6601, pg_catalog.hashtext(NEW.tenant_id::text));
    IF EXISTS (
      WITH RECURSIVE up AS (
        SELECT d.id, d.parent_id, 1 AS depth
        FROM public.departments d
        WHERE d.tenant_id = NEW.tenant_id AND d.id = NEW.parent_id
        UNION ALL
        SELECT d.id, d.parent_id, up.depth + 1
        FROM public.departments d
        JOIN up ON d.tenant_id = NEW.tenant_id AND d.id = up.parent_id
        WHERE up.depth < 10000
      )
      SELECT 1 FROM up WHERE up.id = NEW.id
    ) THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'mdf.parent_cycle';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

-- A location's time zone is an IANA name the database knows (a CHECK cannot
-- hold a subquery, and pg_timezone_names is a view). Checked when new or changed.
CREATE FUNCTION public.mdf_timezone_check()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF (TG_OP = 'INSERT' OR NEW.timezone IS DISTINCT FROM OLD.timezone)
     AND (NEW.timezone ~ '^(posix|right)/' OR NEW.timezone = 'posixrules'
          OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_timezone_names z WHERE z.name = NEW.timezone)) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'mdf.timezone_invalid', DETAIL = 'timezone';
  END IF;
  RETURN NEW;
END;
$$;

DO $$
DECLARE
  o record;
BEGIN
  FOR o IN SELECT table_name, labels_table FROM public.mdf_objects WHERE kind = 'foundation' LOOP
    EXECUTE format('CREATE TRIGGER %1$s_mdf_guard BEFORE INSERT OR UPDATE ON public.%1$I
                    FOR EACH ROW EXECUTE FUNCTION public.mdf_foundation_guard()', o.table_name);
    EXECUTE format('CREATE TRIGGER %1$s_mdf_name AFTER INSERT OR UPDATE OF name ON public.%1$I
                    FOR EACH ROW EXECUTE FUNCTION public.mdf_name_to_label()', o.table_name);
    EXECUTE format('CREATE TRIGGER %1$s_mdf_guard BEFORE INSERT OR UPDATE ON public.%1$I
                    FOR EACH ROW EXECUTE FUNCTION public.mdf_labels_guard()', o.labels_table);
    EXECUTE format('CREATE TRIGGER %1$s_mdf_name AFTER INSERT OR UPDATE OF label ON public.%1$I
                    FOR EACH ROW EXECUTE FUNCTION public.mdf_label_to_name()', o.labels_table);
  END LOOP;
END $$;

CREATE TRIGGER departments_mdf_cycle
  BEFORE UPDATE OF parent_id ON public.departments
  FOR EACH ROW EXECUTE FUNCTION public.mdf_department_cycle_guard();

CREATE TRIGGER locations_mdf_timezone
  BEFORE INSERT OR UPDATE OF timezone ON public.locations
  FOR EACH ROW EXECUTE FUNCTION public.mdf_timezone_check();

REVOKE ALL ON FUNCTION public.mdf_foundation_guard() FROM PUBLIC, anon, authenticated, service_role, prisma_app;
REVOKE ALL ON FUNCTION public.mdf_labels_guard() FROM PUBLIC, anon, authenticated, service_role, prisma_app;
REVOKE ALL ON FUNCTION public.mdf_name_to_label() FROM PUBLIC, anon, authenticated, service_role, prisma_app;
REVOKE ALL ON FUNCTION public.mdf_label_to_name() FROM PUBLIC, anon, authenticated, service_role, prisma_app;
REVOKE ALL ON FUNCTION public.mdf_department_cycle_guard() FROM PUBLIC, anon, authenticated, service_role, prisma_app;
REVOKE ALL ON FUNCTION public.mdf_timezone_check() FROM PUBLIC, anon, authenticated, service_role, prisma_app;

-- ─── 6. RLS and privileges ─────────────────────────────────────────────────

DO $$
DECLARE
  o record;
BEGIN
  FOR o IN SELECT table_name, labels_table FROM public.mdf_objects WHERE kind = 'foundation' LOOP
    -- The record tables already ENABLE + FORCE RLS; said again so the contract reads in one place.
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', o.table_name);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', o.table_name);
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', o.labels_table);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', o.labels_table);

    -- Writes only by prisma_app, by column (below); 5a's table-level grant goes.
    EXECUTE format('REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.%I FROM PUBLIC, anon, authenticated, service_role, prisma_app',
                   o.table_name);
    EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC, anon, authenticated, service_role, prisma_app', o.labels_table);
    EXECUTE format('GRANT SELECT ON public.%I TO authenticated, prisma_app, service_role', o.labels_table);

    -- departments has had one for authenticated only (D46); every writer now.
    EXECUTE format('DROP POLICY IF EXISTS no_hard_delete_authenticated ON public.%I', o.table_name);
    EXECUTE format('CREATE POLICY no_hard_delete_authenticated ON public.%I
                    AS RESTRICTIVE FOR DELETE TO authenticated, prisma_app, service_role USING (false)', o.table_name);

    EXECUTE format('CREATE POLICY %1$s_select ON public.%1$I FOR SELECT TO authenticated, prisma_app
                    USING (tenant_id = (SELECT public.requesting_tenant_id()))', o.labels_table);
    EXECUTE format('CREATE POLICY %1$s_rbp_insert ON public.%1$I FOR INSERT TO prisma_app
                    WITH CHECK (tenant_id = (SELECT public.requesting_tenant_id())
                                AND (SELECT public.rbp_has_permission(''ec.manage_org_structure'', ''edit''))
                                AND (SELECT public.requesting_aal2()))', o.labels_table);
    EXECUTE format('CREATE POLICY %1$s_rbp_update ON public.%1$I FOR UPDATE TO prisma_app
                    USING (tenant_id = (SELECT public.requesting_tenant_id())
                           AND (SELECT public.rbp_has_permission(''ec.manage_org_structure'', ''edit''))
                           AND (SELECT public.requesting_aal2()))
                    WITH CHECK (tenant_id = (SELECT public.requesting_tenant_id())
                                AND (SELECT public.rbp_has_permission(''ec.manage_org_structure'', ''edit''))
                                AND (SELECT public.requesting_aal2()))', o.labels_table);
    EXECUTE format('CREATE POLICY no_hard_delete_authenticated ON public.%I
                    AS RESTRICTIVE FOR DELETE TO authenticated, prisma_app, service_role USING (false)', o.labels_table);

    EXECUTE format('GRANT INSERT (tenant_id, record_id, locale, label) ON public.%I TO prisma_app', o.labels_table);
    EXECUTE format('GRANT UPDATE (label) ON public.%I TO prisma_app', o.labels_table);
  END LOOP;
END $$;

-- The columns prisma_app writes. Never UPDATE on id, tenant_id, code, name
-- (the es-MX label's mirror), created_at, updated_at or updated_by.
GRANT INSERT (tenant_id, code, name, country, rfc, status, effective_start, effective_end)
  ON public.legal_entities TO prisma_app;
GRANT UPDATE (country, rfc, status, effective_start, effective_end)
  ON public.legal_entities TO prisma_app;

GRANT INSERT (tenant_id, code, name, legal_entity_id, status, effective_start, effective_end)
  ON public.business_units TO prisma_app;
GRANT UPDATE (legal_entity_id, status, effective_start, effective_end)
  ON public.business_units TO prisma_app;

GRANT INSERT (tenant_id, code, name, address, city, state, country, postal_code, timezone,
              status, effective_start, effective_end)
  ON public.locations TO prisma_app;
GRANT UPDATE (address, city, state, country, postal_code, timezone, status, effective_start, effective_end)
  ON public.locations TO prisma_app;

GRANT INSERT (tenant_id, code, name, parent_id, cost_center, legal_entity_id, business_unit_id,
              location_id, status, effective_start, effective_end)
  ON public.departments TO prisma_app;
GRANT UPDATE (parent_id, cost_center, legal_entity_id, business_unit_id, location_id,
              status, effective_start, effective_end)
  ON public.departments TO prisma_app;

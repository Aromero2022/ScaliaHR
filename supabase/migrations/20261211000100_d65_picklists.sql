-- D65, Phase 11 PR 4a: the Picklist Center (accepted by the user on 2026-12-07).
--
-- Four tables, every one with tenant_id NOT NULL and composite foreign keys on
-- (tenant_id, id), so a label, a value or a parent can never point into
-- another tenant:
--   picklists              a list: code (immutable), status, is_system, parent
--   picklist_labels        its name per locale (es-MX required)
--   picklist_values        a value: external_code (immutable), order, status,
--                          validity window, parent value, is_locked
--   picklist_value_labels  a value's label per locale (es-MX required)
--
-- Records store the external code, never the label (no field consumes a
-- picklist in 4a; the first fields come in 4b). Nothing is ever deleted: a
-- value is deactivated or its validity ends; a customer picklist is
-- deactivated; a system picklist stays active.
--
-- Writes: only prisma_app (the Server Actions, through asSession), and only
-- with admin.manage_picklists edit and an AAL2 session (requesting_aal2()).
-- authenticated (the Data API) only reads, within its tenant. No role holds
-- DELETE. UPDATE is granted per column, never on code, external_code,
-- tenant_id, picklist_id, value_id, locale, is_system, is_locked or
-- parent_picklist_id, and the guard triggers repeat it for every role but the
-- platform (migrations and the seed). is_system and is_locked are set only by
-- the platform.
--
-- is_locked (D65, decision 12): it locks the status of a value whose code the
-- system really uses (the three skill categories, 4b), and with it its
-- validity window, which is the other way a value stops being offered.

-- ─── 0. AAL2 of the writer ─────────────────────────────────────────────────

-- The session's assurance level, from the same claims requesting_tenant_id()
-- reads. The Data API carries Supabase's own `aal`; asSession() passes the one
-- getClaims() verified.
CREATE FUNCTION public.requesting_aal2()
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  -- NULLIF: a pooled connection can hold the setting as '' after a transaction
  -- that set it; '' is no claims (false), not a JSON error.
  SELECT coalesce(nullif(current_setting('request.jwt.claims', true), '')::json ->> 'aal', '') = 'aal2';
$$;

REVOKE ALL ON FUNCTION public.requesting_aal2() FROM PUBLIC, anon, authenticated, service_role, prisma_app;
GRANT EXECUTE ON FUNCTION public.requesting_aal2() TO authenticated, prisma_app;

-- ─── 1. Tables ─────────────────────────────────────────────────────────────

CREATE TABLE public.picklists (
  id                 uuid        NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  tenant_id          uuid        NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  code               text        NOT NULL,
  status             text        NOT NULL DEFAULT 'active',
  is_system          boolean     NOT NULL DEFAULT false,
  parent_picklist_id uuid,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  updated_by         uuid,
  CONSTRAINT picklists_tenant_id_id_key UNIQUE (tenant_id, id),
  CONSTRAINT picklists_tenant_code_key UNIQUE (tenant_id, code),
  CONSTRAINT picklists_parent_fkey FOREIGN KEY (tenant_id, parent_picklist_id)
    REFERENCES public.picklists(tenant_id, id),
  CONSTRAINT picklists_updated_by_fkey FOREIGN KEY (tenant_id, updated_by)
    REFERENCES public.users(tenant_id, id),
  CONSTRAINT picklists_code_format CHECK (code ~ '^[a-z][a-z0-9_]{1,62}$'),
  CONSTRAINT picklists_status_check CHECK (status IN ('active', 'inactive')),
  CONSTRAINT picklists_system_active CHECK (NOT is_system OR status = 'active'),
  CONSTRAINT picklists_parent_not_self CHECK (parent_picklist_id IS DISTINCT FROM id)
);

CREATE INDEX idx_picklists_parent ON public.picklists (tenant_id, parent_picklist_id);
CREATE INDEX idx_picklists_updated_by ON public.picklists (tenant_id, updated_by);

CREATE TABLE public.picklist_labels (
  tenant_id   uuid        NOT NULL,
  picklist_id uuid        NOT NULL,
  locale      text        NOT NULL,
  label       text        NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  updated_by  uuid,
  PRIMARY KEY (tenant_id, picklist_id, locale),
  CONSTRAINT picklist_labels_picklist_fkey FOREIGN KEY (tenant_id, picklist_id)
    REFERENCES public.picklists(tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT picklist_labels_updated_by_fkey FOREIGN KEY (tenant_id, updated_by)
    REFERENCES public.users(tenant_id, id),
  CONSTRAINT picklist_labels_locale_check CHECK (locale IN ('es-MX', 'en-US')),
  CONSTRAINT picklist_labels_label_check CHECK (
    char_length(label) BETWEEN 1 AND 200 AND btrim(label) <> '' AND label !~ '[[:cntrl:]]'
  )
);

CREATE INDEX idx_picklist_labels_updated_by ON public.picklist_labels (tenant_id, updated_by);

CREATE TABLE public.picklist_values (
  id              uuid        NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  tenant_id       uuid        NOT NULL,
  picklist_id     uuid        NOT NULL,
  external_code   text        NOT NULL,
  sort_order      integer     NOT NULL DEFAULT 0,
  status          text        NOT NULL DEFAULT 'active',
  effective_start date        NOT NULL DEFAULT current_date,
  effective_end   date,
  parent_value_id uuid,
  is_locked       boolean     NOT NULL DEFAULT false,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  updated_by      uuid,
  CONSTRAINT picklist_values_tenant_id_id_key UNIQUE (tenant_id, id),
  CONSTRAINT picklist_values_code_key UNIQUE (tenant_id, picklist_id, external_code),
  CONSTRAINT picklist_values_picklist_fkey FOREIGN KEY (tenant_id, picklist_id)
    REFERENCES public.picklists(tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT picklist_values_parent_fkey FOREIGN KEY (tenant_id, parent_value_id)
    REFERENCES public.picklist_values(tenant_id, id),
  CONSTRAINT picklist_values_updated_by_fkey FOREIGN KEY (tenant_id, updated_by)
    REFERENCES public.users(tenant_id, id),
  -- Legacy texts become codes in 4b, so the database only bounds the code;
  -- the strict format of a new code is zod's (D65).
  CONSTRAINT picklist_values_code_check CHECK (
    char_length(external_code) BETWEEN 1 AND 128 AND btrim(external_code) <> ''
    AND external_code !~ '[[:cntrl:]]'
  ),
  CONSTRAINT picklist_values_sort_order_check CHECK (sort_order BETWEEN 0 AND 100000),
  CONSTRAINT picklist_values_status_check CHECK (status IN ('active', 'inactive')),
  CONSTRAINT picklist_values_validity_check CHECK (effective_end IS NULL OR effective_end >= effective_start),
  CONSTRAINT picklist_values_parent_not_self CHECK (parent_value_id IS DISTINCT FROM id)
);

-- One indexed read per form: a tenant's values of some picklists, in order.
CREATE INDEX idx_picklist_values_order ON public.picklist_values (tenant_id, picklist_id, sort_order);
CREATE INDEX idx_picklist_values_parent ON public.picklist_values (tenant_id, parent_value_id);
CREATE INDEX idx_picklist_values_updated_by ON public.picklist_values (tenant_id, updated_by);

CREATE TABLE public.picklist_value_labels (
  tenant_id  uuid        NOT NULL,
  value_id   uuid        NOT NULL,
  locale     text        NOT NULL,
  label      text        NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid,
  PRIMARY KEY (tenant_id, value_id, locale),
  CONSTRAINT picklist_value_labels_value_fkey FOREIGN KEY (tenant_id, value_id)
    REFERENCES public.picklist_values(tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT picklist_value_labels_updated_by_fkey FOREIGN KEY (tenant_id, updated_by)
    REFERENCES public.users(tenant_id, id),
  CONSTRAINT picklist_value_labels_locale_check CHECK (locale IN ('es-MX', 'en-US')),
  CONSTRAINT picklist_value_labels_label_check CHECK (
    char_length(label) BETWEEN 1 AND 200 AND btrim(label) <> '' AND label !~ '[[:cntrl:]]'
  )
);

CREATE INDEX idx_picklist_value_labels_updated_by ON public.picklist_value_labels (tenant_id, updated_by);

COMMENT ON TABLE public.picklists IS 'D65: a tenant''s list of values (Picklist Center); records store its values'' external codes.';
COMMENT ON TABLE public.picklist_labels IS 'D65: a picklist''s name per locale; es-MX is required.';
COMMENT ON TABLE public.picklist_values IS 'D65: a picklist value; external_code is immutable, a value is deactivated or its validity ends, never deleted.';
COMMENT ON TABLE public.picklist_value_labels IS 'D65: a picklist value''s label per locale; es-MX is required.';

-- ─── 2. RLS and privileges ─────────────────────────────────────────────────

ALTER TABLE public.picklists ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.picklists FORCE ROW LEVEL SECURITY;
ALTER TABLE public.picklist_labels ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.picklist_labels FORCE ROW LEVEL SECURITY;
ALTER TABLE public.picklist_values ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.picklist_values FORCE ROW LEVEL SECURITY;
ALTER TABLE public.picklist_value_labels ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.picklist_value_labels FORCE ROW LEVEL SECURITY;

-- Supabase's default privileges grant every new table to the API roles; none
-- of them keeps anything it is not given back below.
REVOKE ALL ON public.picklists FROM PUBLIC, anon, authenticated, service_role, prisma_app;
REVOKE ALL ON public.picklist_labels FROM PUBLIC, anon, authenticated, service_role, prisma_app;
REVOKE ALL ON public.picklist_values FROM PUBLIC, anon, authenticated, service_role, prisma_app;
REVOKE ALL ON public.picklist_value_labels FROM PUBLIC, anon, authenticated, service_role, prisma_app;

-- Every member of the tenant reads the lists: their labels show on records.
GRANT SELECT (id, tenant_id, code, status, is_system, parent_picklist_id, updated_at)
  ON public.picklists TO authenticated;
GRANT SELECT (tenant_id, picklist_id, locale, label) ON public.picklist_labels TO authenticated;
GRANT SELECT (id, tenant_id, picklist_id, external_code, sort_order, status, effective_start,
              effective_end, parent_value_id, is_locked)
  ON public.picklist_values TO authenticated;
GRANT SELECT (tenant_id, value_id, locale, label) ON public.picklist_value_labels TO authenticated;

GRANT SELECT ON public.picklists, public.picklist_labels, public.picklist_values,
  public.picklist_value_labels TO prisma_app, service_role;

GRANT INSERT (tenant_id, code, status, parent_picklist_id) ON public.picklists TO prisma_app;
GRANT UPDATE (status) ON public.picklists TO prisma_app;
GRANT INSERT (tenant_id, picklist_id, locale, label) ON public.picklist_labels TO prisma_app;
GRANT UPDATE (label) ON public.picklist_labels TO prisma_app;
GRANT INSERT (tenant_id, picklist_id, external_code, sort_order, status, effective_start,
              effective_end, parent_value_id)
  ON public.picklist_values TO prisma_app;
GRANT UPDATE (sort_order, status, effective_start, effective_end, parent_value_id)
  ON public.picklist_values TO prisma_app;
GRANT INSERT (tenant_id, value_id, locale, label) ON public.picklist_value_labels TO prisma_app;
GRANT UPDATE (label) ON public.picklist_value_labels TO prisma_app;

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['picklists', 'picklist_labels', 'picklist_values', 'picklist_value_labels'] LOOP
    EXECUTE format(
      'CREATE POLICY %1$s_select ON public.%1$I FOR SELECT TO authenticated, prisma_app
         USING (tenant_id = (SELECT public.requesting_tenant_id()))', t);
    EXECUTE format(
      'CREATE POLICY %1$s_insert ON public.%1$I FOR INSERT TO prisma_app
         WITH CHECK (tenant_id = (SELECT public.requesting_tenant_id())
                     AND (SELECT public.rbp_has_permission(''admin.manage_picklists'', ''edit''))
                     AND (SELECT public.requesting_aal2()))', t);
    EXECUTE format(
      'CREATE POLICY %1$s_update ON public.%1$I FOR UPDATE TO prisma_app
         USING (tenant_id = (SELECT public.requesting_tenant_id())
                AND (SELECT public.rbp_has_permission(''admin.manage_picklists'', ''edit''))
                AND (SELECT public.requesting_aal2()))
         WITH CHECK (tenant_id = (SELECT public.requesting_tenant_id())
                     AND (SELECT public.rbp_has_permission(''admin.manage_picklists'', ''edit''))
                     AND (SELECT public.requesting_aal2()))', t);
    EXECUTE format(
      'CREATE POLICY no_hard_delete_authenticated ON public.%1$I
         AS RESTRICTIVE FOR DELETE TO authenticated, prisma_app, service_role USING (false)', t);
  END LOOP;
END $$;

-- ─── 3. Guards ─────────────────────────────────────────────────────────────

CREATE FUNCTION public.picklists_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_platform boolean := public.rbp_writer_is_platform();
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NOT v_platform AND NEW.is_system THEN
      RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'picklist.system_platform_only';
    END IF;
  ELSE
    IF NEW.id IS DISTINCT FROM OLD.id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
       OR NEW.code IS DISTINCT FROM OLD.code OR NEW.is_system IS DISTINCT FROM OLD.is_system
       OR NEW.parent_picklist_id IS DISTINCT FROM OLD.parent_picklist_id
       OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
      RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'picklist.identity_frozen';
    END IF;
  END IF;
  NEW.updated_at := now();
  NEW.updated_by := CASE WHEN v_platform THEN NULL ELSE public.current_app_user_id() END;
  RETURN NEW;
END;
$$;

CREATE TRIGGER picklists_guard
  BEFORE INSERT OR UPDATE ON public.picklists
  FOR EACH ROW EXECUTE FUNCTION public.picklists_guard();

CREATE FUNCTION public.picklist_values_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_platform       boolean := public.rbp_writer_is_platform();
  v_parent_list    uuid;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NOT v_platform AND NEW.is_locked THEN
      RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'picklist.locked_platform_only';
    END IF;
  ELSE
    IF NEW.id IS DISTINCT FROM OLD.id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
       OR NEW.picklist_id IS DISTINCT FROM OLD.picklist_id
       OR NEW.external_code IS DISTINCT FROM OLD.external_code
       OR NEW.is_locked IS DISTINCT FROM OLD.is_locked
       OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
      RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'picklist.value_identity_frozen';
    END IF;
    IF NOT v_platform AND OLD.is_locked
       AND (NEW.status IS DISTINCT FROM OLD.status
            OR NEW.effective_start IS DISTINCT FROM OLD.effective_start
            OR NEW.effective_end IS DISTINCT FROM OLD.effective_end) THEN
      RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'picklist.value_locked';
    END IF;
  END IF;

  -- The cascade: a value of a child picklist names a value of the parent
  -- picklist (same tenant by the composite key); a value of a picklist with no
  -- parent names none.
  SELECT p.parent_picklist_id INTO v_parent_list
  FROM public.picklists p
  WHERE p.tenant_id = NEW.tenant_id AND p.id = NEW.picklist_id;

  IF v_parent_list IS NULL THEN
    IF NEW.parent_value_id IS NOT NULL THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'picklist.parent_not_allowed';
    END IF;
  ELSIF NEW.parent_value_id IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'picklist.parent_required';
  ELSIF NOT EXISTS (
    SELECT 1 FROM public.picklist_values pv
    WHERE pv.tenant_id = NEW.tenant_id AND pv.id = NEW.parent_value_id
      AND pv.picklist_id = v_parent_list
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'picklist.parent_wrong_picklist';
  END IF;

  NEW.updated_at := now();
  NEW.updated_by := CASE WHEN v_platform THEN NULL ELSE public.current_app_user_id() END;
  RETURN NEW;
END;
$$;

CREATE TRIGGER picklist_values_guard
  BEFORE INSERT OR UPDATE ON public.picklist_values
  FOR EACH ROW EXECUTE FUNCTION public.picklist_values_guard();

-- The two label tables: what a label belongs to and its locale never change.
CREATE FUNCTION public.picklist_labels_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_platform boolean := public.rbp_writer_is_platform();
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.locale IS DISTINCT FROM OLD.locale
       OR (TG_TABLE_NAME = 'picklist_labels'
           AND (to_jsonb(NEW) ->> 'picklist_id') IS DISTINCT FROM (to_jsonb(OLD) ->> 'picklist_id'))
       OR (TG_TABLE_NAME = 'picklist_value_labels'
           AND (to_jsonb(NEW) ->> 'value_id') IS DISTINCT FROM (to_jsonb(OLD) ->> 'value_id')) THEN
      RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'picklist.label_identity_frozen';
    END IF;
  END IF;
  NEW.updated_at := now();
  NEW.updated_by := CASE WHEN v_platform THEN NULL ELSE public.current_app_user_id() END;
  RETURN NEW;
END;
$$;

CREATE TRIGGER picklist_labels_guard
  BEFORE INSERT OR UPDATE ON public.picklist_labels
  FOR EACH ROW EXECUTE FUNCTION public.picklist_labels_guard();

CREATE TRIGGER picklist_value_labels_guard
  BEFORE INSERT OR UPDATE ON public.picklist_value_labels
  FOR EACH ROW EXECUTE FUNCTION public.picklist_labels_guard();

-- es-MX is required: checked at commit, so a picklist or a value and its
-- labels are written in one transaction. Labels are never deleted and their
-- locale never changes, so the check on insert holds for good.
CREATE FUNCTION public.picklists_require_es_mx()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF TG_TABLE_NAME = 'picklists' THEN
    IF NOT EXISTS (
      SELECT 1 FROM public.picklist_labels l
      WHERE l.tenant_id = NEW.tenant_id AND l.picklist_id = NEW.id AND l.locale = 'es-MX'
    ) THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'picklist.es_mx_required';
    END IF;
  ELSIF NOT EXISTS (
    SELECT 1 FROM public.picklist_value_labels l
    WHERE l.tenant_id = NEW.tenant_id AND l.value_id = NEW.id AND l.locale = 'es-MX'
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'picklist.es_mx_required';
  END IF;
  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER picklists_require_es_mx
  AFTER INSERT ON public.picklists
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION public.picklists_require_es_mx();

CREATE CONSTRAINT TRIGGER picklist_values_require_es_mx
  AFTER INSERT ON public.picklist_values
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION public.picklists_require_es_mx();

-- Trigger functions run as their owner; nobody calls them directly.
REVOKE ALL ON FUNCTION public.picklists_guard() FROM PUBLIC, anon, authenticated, service_role, prisma_app;
REVOKE ALL ON FUNCTION public.picklist_values_guard() FROM PUBLIC, anon, authenticated, service_role, prisma_app;
REVOKE ALL ON FUNCTION public.picklist_labels_guard() FROM PUBLIC, anon, authenticated, service_role, prisma_app;
REVOKE ALL ON FUNCTION public.picklists_require_es_mx() FROM PUBLIC, anon, authenticated, service_role, prisma_app;

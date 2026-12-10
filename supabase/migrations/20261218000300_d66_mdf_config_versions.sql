-- D66 (Phase 11 PR 5e, «Versions», decision 5): the tenant's field
-- configuration of a framework object, versioned like a D59 workflow.
--
-- mdf_config_versions: one row per version of an object's configuration, per
-- tenant: draft, published or retired; one live draft and one published
-- version per object. mdf_field_config: one row per (version, field) with its
-- labels per locale, required, visible and order; a draft holds a row for
-- every field of the object (a full snapshot), and publishing fills a field a
-- later migration added with the registry's defaults.
--
-- Only foundation objects and EC elements are configured (registered objects
-- have their own tables, PR 5f and 5g).
--
-- Writers and readers:
-- - The Data API (authenticated) reads and never writes. prisma_app writes a
--   draft, with admin.manage_object_config (edit) and AAL2, by an explicit
--   column list: it never names a version number (the guard assigns it), a
--   status or a stamp. Neither role deletes: a draft is discarded by
--   deleted_at (MDF_CONFIG_DRAFT_DELETED), and a RESTRICTIVE USING (false)
--   DELETE policy refuses the rest.
-- - A published or retired version is read by every member of the tenant
--   (forms need its labels and required fields); a draft only by holders of
--   the key (view or edit).
-- - A published or retired version never changes, for every role, the owner
--   and SECURITY DEFINER functions included: the guard refuses any change to
--   a version that is not a live draft other than retiring a published one,
--   and any write to a field of a version that is not a live draft.
-- - mdf_config_publish(version, expected updated_at) publishes a draft and
--   retires the published version in one transaction, with its audit entry.
--   SECURITY DEFINER with an empty search_path; it checks the tenant, the key
--   (edit) and requesting_aal2() itself, and only prisma_app may execute it.
--   Its owner bypasses RLS, so every statement in it filters by the tenant.
--
-- Saving a draft updates its version row first (its updated_at is what an
-- editor saw, and what publish compares), then the field rows: two saves
-- wait on the version's row lock instead of each holding a share lock and
-- waiting for the other.

-- ─── 1. Tables ─────────────────────────────────────────────────────────────

CREATE TABLE public.mdf_config_versions (
  id           uuid        NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  tenant_id    uuid        NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  object_code  text        NOT NULL REFERENCES public.mdf_objects(code),
  version      integer     NOT NULL,
  status       text        NOT NULL DEFAULT 'draft',
  created_at   timestamptz NOT NULL DEFAULT now(),
  created_by   uuid,
  updated_at   timestamptz NOT NULL DEFAULT now(),
  updated_by   uuid,
  published_at timestamptz,
  published_by uuid,
  retired_at   timestamptz,
  deleted_at   timestamptz,
  deleted_by   uuid,
  CONSTRAINT mdf_config_versions_status_check CHECK (status IN ('draft', 'published', 'retired')),
  CONSTRAINT mdf_config_versions_version_check CHECK (version >= 1),
  CONSTRAINT mdf_config_versions_deleted_draft CHECK (deleted_at IS NULL OR status = 'draft'),
  CONSTRAINT mdf_config_versions_published_stamp CHECK ((status = 'draft') = (published_at IS NULL)),
  CONSTRAINT mdf_config_versions_retired_stamp CHECK ((status = 'retired') = (retired_at IS NOT NULL)),
  CONSTRAINT mdf_config_versions_tenant_id_key UNIQUE (tenant_id, id),
  CONSTRAINT mdf_config_versions_tenant_id_object_key UNIQUE (tenant_id, id, object_code),
  CONSTRAINT mdf_config_versions_version_key UNIQUE (tenant_id, object_code, version),
  CONSTRAINT mdf_config_versions_created_by_fkey FOREIGN KEY (tenant_id, created_by) REFERENCES public.users(tenant_id, id),
  CONSTRAINT mdf_config_versions_updated_by_fkey FOREIGN KEY (tenant_id, updated_by) REFERENCES public.users(tenant_id, id),
  CONSTRAINT mdf_config_versions_published_by_fkey FOREIGN KEY (tenant_id, published_by) REFERENCES public.users(tenant_id, id),
  CONSTRAINT mdf_config_versions_deleted_by_fkey FOREIGN KEY (tenant_id, deleted_by) REFERENCES public.users(tenant_id, id)
);

CREATE UNIQUE INDEX mdf_config_versions_one_draft_key
  ON public.mdf_config_versions (tenant_id, object_code) WHERE status = 'draft' AND deleted_at IS NULL;
CREATE UNIQUE INDEX mdf_config_versions_one_published_key
  ON public.mdf_config_versions (tenant_id, object_code) WHERE status = 'published';
CREATE INDEX idx_mdf_config_versions_object ON public.mdf_config_versions (object_code);
CREATE INDEX idx_mdf_config_versions_created_by ON public.mdf_config_versions (tenant_id, created_by);
CREATE INDEX idx_mdf_config_versions_updated_by ON public.mdf_config_versions (tenant_id, updated_by);
CREATE INDEX idx_mdf_config_versions_published_by ON public.mdf_config_versions (tenant_id, published_by);
CREATE INDEX idx_mdf_config_versions_deleted_by ON public.mdf_config_versions (tenant_id, deleted_by);

CREATE TABLE public.mdf_field_config (
  tenant_id   uuid        NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  version_id  uuid        NOT NULL,
  object_code text        NOT NULL,
  field_code  text        NOT NULL,
  required    boolean     NOT NULL,
  visible     boolean     NOT NULL,
  sort_order  integer     NOT NULL,
  label_es_mx text,
  label_en_us text,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  updated_by  uuid,
  CONSTRAINT mdf_field_config_pkey PRIMARY KEY (version_id, field_code),
  CONSTRAINT mdf_field_config_version_fkey FOREIGN KEY (tenant_id, version_id, object_code)
    REFERENCES public.mdf_config_versions (tenant_id, id, object_code),
  CONSTRAINT mdf_field_config_field_fkey FOREIGN KEY (object_code, field_code)
    REFERENCES public.mdf_fields (object_code, field_code),
  CONSTRAINT mdf_field_config_updated_by_fkey FOREIGN KEY (tenant_id, updated_by) REFERENCES public.users(tenant_id, id),
  -- A required field cannot be hidden (section (d)).
  CONSTRAINT mdf_field_config_required_visible CHECK (visible OR NOT required),
  CONSTRAINT mdf_field_config_sort_order CHECK (sort_order BETWEEN 1 AND 10000),
  -- A label, when the tenant gives one, is a trimmed text of 1 to 120 characters; NULL is the platform's.
  CONSTRAINT mdf_field_config_label_es_mx CHECK (label_es_mx IS NULL OR (char_length(label_es_mx) BETWEEN 1 AND 120 AND label_es_mx = btrim(label_es_mx))),
  CONSTRAINT mdf_field_config_label_en_us CHECK (label_en_us IS NULL OR (char_length(label_en_us) BETWEEN 1 AND 120 AND label_en_us = btrim(label_en_us)))
);

CREATE INDEX idx_mdf_field_config_tenant_version ON public.mdf_field_config (tenant_id, version_id, object_code);
CREATE INDEX idx_mdf_field_config_field ON public.mdf_field_config (object_code, field_code);
CREATE INDEX idx_mdf_field_config_updated_by ON public.mdf_field_config (tenant_id, updated_by);

COMMENT ON TABLE public.mdf_config_versions IS
  'D66 (PR 5e): versions of a tenant''s field configuration of a framework object (draft, published, retired), like D59''s workflow versions.';
COMMENT ON TABLE public.mdf_field_config IS
  'D66 (PR 5e): a field''s configuration in a version: labels per locale (NULL is the platform''s), required, visible, order.';

-- ─── 2. Guards ─────────────────────────────────────────────────────────────

CREATE FUNCTION public.mdf_config_version_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_actor uuid := CASE WHEN public.rbp_writer_is_platform() THEN NULL ELSE public.current_app_user_id() END;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NOT EXISTS (
      SELECT 1 FROM public.mdf_objects o WHERE o.code = NEW.object_code AND o.kind IN ('foundation', 'element')
    ) THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'mdf.config_object_not_configurable', DETAIL = NEW.object_code;
    END IF;
    -- One more than any version the object ever had in the tenant, discarded drafts included: a number names one
    -- row for good (audit entries cite it). Two drafts at once meet the one-draft index.
    SELECT coalesce(max(v.version), 0) + 1 INTO NEW.version
    FROM public.mdf_config_versions v
    WHERE v.tenant_id = NEW.tenant_id AND v.object_code = NEW.object_code;
    NEW.created_at := now();
    NEW.created_by := v_actor;
    NEW.updated_at := now();
    NEW.updated_by := v_actor;
    RETURN NEW;
  END IF;

  IF (NEW.id, NEW.tenant_id, NEW.object_code, NEW.version, NEW.created_at, NEW.created_by)
     IS DISTINCT FROM (OLD.id, OLD.tenant_id, OLD.object_code, OLD.version, OLD.created_at, OLD.created_by) THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'mdf.config_identity_frozen';
  END IF;

  IF OLD.status = 'draft' AND OLD.deleted_at IS NULL THEN
    -- A live draft changes under its policies; prisma_app holds no UPDATE on status, so only the publish function
    -- (or the platform) makes it published. A discard stamps who and when.
    IF NEW.deleted_at IS NOT NULL THEN
      NEW.deleted_at := now();
      NEW.deleted_by := v_actor;
    END IF;
    NEW.updated_at := now();
    NEW.updated_by := v_actor;
    RETURN NEW;
  END IF;

  -- A published version only goes to retired, and nothing else of it changes.
  IF OLD.status = 'published' AND NEW.status = 'retired'
     AND (NEW.updated_at, NEW.updated_by, NEW.published_at, NEW.published_by, NEW.deleted_at, NEW.deleted_by)
         IS NOT DISTINCT FROM
         (OLD.updated_at, OLD.updated_by, OLD.published_at, OLD.published_by, OLD.deleted_at, OLD.deleted_by)
  THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'mdf.config_not_draft';
END;
$$;

-- A field's configuration is written only while its version is a live draft (locked FOR SHARE: a publish, FOR
-- UPDATE, waits for the write). The tenant only tightens: a field the column or the platform requires stays required.
CREATE FUNCTION public.mdf_field_config_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_status     text;
  v_deleted_at timestamptz;
BEGIN
  IF TG_OP = 'UPDATE' AND (NEW.tenant_id, NEW.version_id, NEW.object_code, NEW.field_code)
       IS DISTINCT FROM (OLD.tenant_id, OLD.version_id, OLD.object_code, OLD.field_code) THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'mdf.config_identity_frozen';
  END IF;
  SELECT v.status, v.deleted_at INTO v_status, v_deleted_at
  FROM public.mdf_config_versions v
  WHERE v.tenant_id = NEW.tenant_id AND v.id = NEW.version_id
  FOR SHARE;
  IF NOT FOUND OR v_status <> 'draft' OR v_deleted_at IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'mdf.config_not_draft';
  END IF;
  IF NOT NEW.required AND EXISTS (
    SELECT 1 FROM public.mdf_fields f
    WHERE f.object_code = NEW.object_code AND f.field_code = NEW.field_code AND f.base_required
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'mdf.config_base_required', DETAIL = NEW.field_code;
  END IF;
  NEW.updated_at := now();
  NEW.updated_by := CASE WHEN public.rbp_writer_is_platform() THEN NULL ELSE public.current_app_user_id() END;
  RETURN NEW;
END;
$$;

CREATE TRIGGER mdf_config_versions_guard BEFORE INSERT OR UPDATE ON public.mdf_config_versions
  FOR EACH ROW EXECUTE FUNCTION public.mdf_config_version_guard();
CREATE TRIGGER mdf_field_config_guard BEFORE INSERT OR UPDATE ON public.mdf_field_config
  FOR EACH ROW EXECUTE FUNCTION public.mdf_field_config_guard();

REVOKE ALL ON FUNCTION public.mdf_config_version_guard() FROM PUBLIC, anon, authenticated, service_role, prisma_app;
REVOKE ALL ON FUNCTION public.mdf_field_config_guard() FROM PUBLIC, anon, authenticated, service_role, prisma_app;

-- ─── 3. Row level security and privileges ──────────────────────────────────

ALTER TABLE public.mdf_config_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.mdf_config_versions FORCE ROW LEVEL SECURITY;
ALTER TABLE public.mdf_field_config ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.mdf_field_config FORCE ROW LEVEL SECURITY;

REVOKE ALL ON public.mdf_config_versions, public.mdf_field_config FROM PUBLIC, anon, authenticated, service_role, prisma_app;
GRANT SELECT ON public.mdf_config_versions, public.mdf_field_config TO authenticated, prisma_app, service_role;
GRANT INSERT (tenant_id, object_code) ON public.mdf_config_versions TO prisma_app;
-- updated_at: a save touches its version first (the guard sets the value); deleted_at: a discard.
GRANT UPDATE (updated_at, deleted_at) ON public.mdf_config_versions TO prisma_app;
GRANT INSERT (tenant_id, version_id, object_code, field_code, required, visible, sort_order, label_es_mx, label_en_us)
  ON public.mdf_field_config TO prisma_app;
GRANT UPDATE (required, visible, sort_order, label_es_mx, label_en_us) ON public.mdf_field_config TO prisma_app;

-- A version that is not a draft is the tenant's; a draft, a key holder's.
CREATE POLICY mdf_config_versions_select ON public.mdf_config_versions FOR SELECT TO authenticated, prisma_app
  USING (
    tenant_id = (SELECT public.requesting_tenant_id())
    AND (status <> 'draft'
         OR (SELECT public.rbp_has_permission('admin.manage_object_config', 'view'))
         OR (SELECT public.rbp_has_permission('admin.manage_object_config', 'edit')))
  );
CREATE POLICY mdf_config_versions_rbp_insert ON public.mdf_config_versions FOR INSERT TO prisma_app
  WITH CHECK (
    tenant_id = (SELECT public.requesting_tenant_id())
    AND status = 'draft' AND deleted_at IS NULL
    AND (SELECT public.rbp_has_permission('admin.manage_object_config', 'edit'))
    AND (SELECT public.requesting_aal2())
  );
-- deleted_at only in USING: a discard sets it.
CREATE POLICY mdf_config_versions_rbp_update ON public.mdf_config_versions FOR UPDATE TO prisma_app
  USING (
    tenant_id = (SELECT public.requesting_tenant_id())
    AND status = 'draft' AND deleted_at IS NULL
    AND (SELECT public.rbp_has_permission('admin.manage_object_config', 'edit'))
    AND (SELECT public.requesting_aal2())
  )
  WITH CHECK (
    tenant_id = (SELECT public.requesting_tenant_id())
    AND status = 'draft'
    AND (SELECT public.rbp_has_permission('admin.manage_object_config', 'edit'))
    AND (SELECT public.requesting_aal2())
  );

-- A field follows its version (the lookup goes from fields to versions only, never back).
CREATE POLICY mdf_field_config_select ON public.mdf_field_config FOR SELECT TO authenticated, prisma_app
  USING (
    tenant_id = (SELECT public.requesting_tenant_id())
    AND EXISTS (
      SELECT 1 FROM public.mdf_config_versions v
      WHERE v.tenant_id = mdf_field_config.tenant_id AND v.id = mdf_field_config.version_id
        AND (v.status <> 'draft'
             OR (SELECT public.rbp_has_permission('admin.manage_object_config', 'view'))
             OR (SELECT public.rbp_has_permission('admin.manage_object_config', 'edit')))
    )
  );
CREATE POLICY mdf_field_config_rbp_insert ON public.mdf_field_config FOR INSERT TO prisma_app
  WITH CHECK (
    tenant_id = (SELECT public.requesting_tenant_id())
    AND (SELECT public.rbp_has_permission('admin.manage_object_config', 'edit'))
    AND (SELECT public.requesting_aal2())
  );
CREATE POLICY mdf_field_config_rbp_update ON public.mdf_field_config FOR UPDATE TO prisma_app
  USING (
    tenant_id = (SELECT public.requesting_tenant_id())
    AND (SELECT public.rbp_has_permission('admin.manage_object_config', 'edit'))
    AND (SELECT public.requesting_aal2())
  )
  WITH CHECK (
    tenant_id = (SELECT public.requesting_tenant_id())
    AND (SELECT public.rbp_has_permission('admin.manage_object_config', 'edit'))
    AND (SELECT public.requesting_aal2())
  );

CREATE POLICY no_hard_delete_authenticated ON public.mdf_config_versions
  AS RESTRICTIVE FOR DELETE TO authenticated, prisma_app, service_role USING (false);
CREATE POLICY no_hard_delete_authenticated ON public.mdf_field_config
  AS RESTRICTIVE FOR DELETE TO authenticated, prisma_app, service_role USING (false);

-- ─── 4. Publishing a draft ─────────────────────────────────────────────────
-- Every version of the object is locked in version order, so two publishes
-- never wait on each other in a cycle. expected_updated_at is the draft the
-- administrator reviewed: any change since then refuses. A field the draft
-- lacks (added to the registry after the draft was made) gets the registry's
-- defaults: its base rule, its base visibility, its order, the platform's labels.
CREATE FUNCTION public.mdf_config_publish(p_version_id uuid, p_expected_updated_at timestamptz)
RETURNS integer
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant  uuid;
  v_actor   uuid;
  v_object  text;
  v_draft   public.mdf_config_versions;
  v_retired integer;
  v_fields  integer;
BEGIN
  -- A pooled connection keeps an empty setting after a transaction that set claims: no session.
  IF nullif(current_setting('request.jwt.claims', true), '') IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'mdf.no_session';
  END IF;
  v_tenant := public.requesting_tenant_id();
  v_actor := public.current_app_user_id();
  IF v_tenant IS NULL OR v_actor IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'mdf.no_session';
  END IF;
  IF NOT public.rbp_has_permission('admin.manage_object_config', 'edit') THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'mdf.config_not_allowed';
  END IF;
  IF NOT public.requesting_aal2() THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'mdf.config_aal2_required';
  END IF;

  -- Missing and another tenant's give the same answer (D21).
  SELECT v.object_code INTO v_object FROM public.mdf_config_versions v
  WHERE v.tenant_id = v_tenant AND v.id = p_version_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'mdf.config_not_draft';
  END IF;

  PERFORM 1 FROM public.mdf_config_versions v
  WHERE v.tenant_id = v_tenant AND v.object_code = v_object
  ORDER BY v.version
  FOR UPDATE;

  SELECT * INTO v_draft FROM public.mdf_config_versions v
  WHERE v.tenant_id = v_tenant AND v.id = p_version_id;
  IF v_draft.status <> 'draft' OR v_draft.deleted_at IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'mdf.config_not_draft';
  END IF;
  IF v_draft.updated_at IS DISTINCT FROM p_expected_updated_at THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'mdf.config_draft_changed';
  END IF;

  INSERT INTO public.mdf_field_config (tenant_id, version_id, object_code, field_code, required, visible, sort_order)
  SELECT v_tenant, v_draft.id, f.object_code, f.field_code, f.base_required, f.base_visible, f.sort_order
  FROM public.mdf_fields f
  WHERE f.object_code = v_object
    AND NOT EXISTS (
      SELECT 1 FROM public.mdf_field_config c
      WHERE c.tenant_id = v_tenant AND c.version_id = v_draft.id AND c.field_code = f.field_code
    );

  SELECT count(*) INTO v_fields FROM public.mdf_field_config c
  WHERE c.tenant_id = v_tenant AND c.version_id = v_draft.id;

  -- Retire first: one published version per object (mdf_config_versions_one_published_key).
  UPDATE public.mdf_config_versions v SET status = 'retired', retired_at = now()
  WHERE v.tenant_id = v_tenant AND v.object_code = v_object AND v.status = 'published'
  RETURNING v.version INTO v_retired;
  UPDATE public.mdf_config_versions v SET status = 'published', published_at = now(), published_by = v_actor
  WHERE v.tenant_id = v_tenant AND v.id = v_draft.id;

  PERFORM public.write_audit_log(
    v_tenant, v_actor, 'MDF_CONFIG_PUBLISHED', v_object, v_draft.id::text,
    jsonb_build_object('object', v_object, 'version', v_draft.version, 'retired_version', v_retired, 'fields', v_fields));
  RETURN v_draft.version;
END;
$$;

REVOKE ALL ON FUNCTION public.mdf_config_publish(uuid, timestamptz) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.mdf_config_publish(uuid, timestamptz) TO prisma_app;

COMMENT ON FUNCTION public.mdf_config_publish(uuid, timestamptz) IS
  'D66 (PR 5e): publishes a draft of a field configuration and retires the published version in one transaction (MDF_CONFIG_PUBLISHED); checks the tenant, admin.manage_object_config (edit) and AAL2; prisma_app only.';

-- D18 (Phase 11 PR 7f-2): the background image of the Glass style on the theme
-- versions (the user's answers of 2026-12-24 to PR 7f, decisions 7 and 8, and
-- of the same day to PR 7f-2, ROADMAP).
--
-- What changes:
-- - theme_versions.glass_background_file_id: the version's background for
--   Glass, a stored file of the purpose glass_background (D75: up to 4 MiB and
--   3840 x 2160 px; stored_files already takes the purpose and its limits).
--   Under the same policies as the other files of a version (the key
--   admin.manage_theme with edit, and AAL2). A version of any preset may name
--   one: it travels with the draft and its versions, and changing the preset
--   does not remove it.
-- - The guard freezes it with the other values of a published or discarded
--   version and checks its purpose; the audit entry and theme_restore carry
--   it; and a file a version names as its Glass background is never soft
--   deleted (storage.file_in_use), as its logos.
-- - tenant_theme() returns its id and hash, and only when the published
--   preset is Glass: the pages of a session read them for the layer of PR 7f-1
--   (apps/web/src/lib/theme/get-tenant-theme.ts).
-- - tenant_brand_file() serves it by id and hash to a session of the tenant,
--   as the logos, and only while the published preset is Glass: what
--   /api/brand/<id>/<sha256> answers. With any other published preset the
--   function returns no row, as for a file that does not exist.
-- - login_brand(), login_brand_file(), email_branding() and email_logo() do
--   not change: the login, the emails and the PDFs never show it.
--
-- tenant_theme() changes its return type, so it is dropped and created again
-- with its grants. It only gains columns, at the end, and its reader names the
-- columns it selects, so a web process of the release before reads it
-- unchanged (D22). Every other function is replaced in place and keeps its
-- privileges; each REVOKE is repeated here so the file says them (D77).

-- ─── 1. theme_versions.glass_background_file_id ────────────────────────────

-- NO ACTION, as the other files: a file a version names stays (stored_file_guard refuses its soft delete as well).
ALTER TABLE public.theme_versions
  ADD COLUMN glass_background_file_id uuid,
  ADD CONSTRAINT theme_versions_glass_background_fkey
    FOREIGN KEY (tenant_id, glass_background_file_id) REFERENCES public.stored_files(tenant_id, id);
CREATE INDEX idx_theme_versions_glass_background ON public.theme_versions (tenant_id, glass_background_file_id);

-- Under the policies of the other files: the key (edit) and AAL2 for any write. No other role gains anything:
-- anon, authenticated and worker_app hold no privilege on the table, and service_role only reads it (its SELECT
-- on every tenant table, which covers the new column as prisma_app's does).
GRANT INSERT (glass_background_file_id) ON public.theme_versions TO prisma_app;
GRANT UPDATE (glass_background_file_id) ON public.theme_versions TO prisma_app;

-- ─── 2. The guard: 7e-2a's, with Glass's background frozen and of its purpose ─

CREATE OR REPLACE FUNCTION public.theme_version_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_actor uuid := CASE WHEN public.rbp_writer_is_platform() THEN NULL ELSE public.current_app_user_id() END;
  v_file  record;
BEGIN
  IF TG_OP = 'INSERT' THEN
    -- A version is born a draft, or published by theme_restore (prisma_app holds no INSERT on status).
    IF NEW.status NOT IN ('draft', 'published') THEN
      RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'theme.not_draft';
    END IF;
    -- One more than any version the tenant ever had: a number names one row for good (audit entries cite it).
    -- Every insert of the tenant (a new draft, theme_restore's copy) takes this lock until it commits, so the
    -- next one reads the max after it and two never get the same number (the unique key would refuse one).
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('theme_versions:' || NEW.tenant_id::text, 0));
    SELECT coalesce(max(t.version), 0) + 1 INTO NEW.version
    FROM public.theme_versions t WHERE t.tenant_id = NEW.tenant_id;
    NEW.created_at := now();
    NEW.created_by := v_actor;
    NEW.updated_at := now();
    NEW.updated_by := v_actor;
    NEW.retired_at := NULL;
    NEW.discarded_at := NULL;
    NEW.discarded_by := NULL;
    IF NEW.status = 'published' THEN
      NEW.published_at := now();
      NEW.published_by := v_actor;
    ELSE
      NEW.published_at := NULL;
      NEW.published_by := NULL;
      NEW.restored_from_version := NULL;
    END IF;
  ELSE
    IF (NEW.id, NEW.tenant_id, NEW.version, NEW.created_at, NEW.created_by, NEW.restored_from_version)
       IS DISTINCT FROM (OLD.id, OLD.tenant_id, OLD.version, OLD.created_at, OLD.created_by, OLD.restored_from_version) THEN
      RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'theme.identity_frozen';
    END IF;

    -- A published version only goes to retired, and nothing else of it changes.
    IF OLD.status = 'published' THEN
      IF NEW.status = 'retired'
         AND (NEW.preset_id, NEW.login_brand, NEW.logo_light_file_id, NEW.logo_dark_file_id, NEW.login_background_file_id,
              NEW.favicon_file_id, NEW.glass_background_file_id, NEW.primary_color, NEW.secondary_color, NEW.font_id,
              NEW.updated_at, NEW.updated_by, NEW.published_at, NEW.published_by, NEW.discarded_at, NEW.discarded_by)
             IS NOT DISTINCT FROM
             (OLD.preset_id, OLD.login_brand, OLD.logo_light_file_id, OLD.logo_dark_file_id, OLD.login_background_file_id,
              OLD.favicon_file_id, OLD.glass_background_file_id, OLD.primary_color, OLD.secondary_color, OLD.font_id,
              OLD.updated_at, OLD.updated_by, OLD.published_at, OLD.published_by, OLD.discarded_at, OLD.discarded_by)
      THEN
        NEW.retired_at := now();
        RETURN NEW;
      END IF;
      RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'theme.not_draft';
    END IF;

    -- PR 7d: a draft is discarded as it is, and a discarded version (like a retired one) never changes again.
    IF OLD.status = 'draft' AND NEW.status = 'discarded' THEN
      IF (NEW.preset_id, NEW.login_brand, NEW.logo_light_file_id, NEW.logo_dark_file_id, NEW.login_background_file_id,
          NEW.favicon_file_id, NEW.glass_background_file_id, NEW.primary_color, NEW.secondary_color, NEW.font_id,
          NEW.updated_at, NEW.updated_by, NEW.published_at, NEW.published_by, NEW.retired_at)
         IS NOT DISTINCT FROM
         (OLD.preset_id, OLD.login_brand, OLD.logo_light_file_id, OLD.logo_dark_file_id, OLD.login_background_file_id,
          OLD.favicon_file_id, OLD.glass_background_file_id, OLD.primary_color, OLD.secondary_color, OLD.font_id,
          OLD.updated_at, OLD.updated_by, OLD.published_at, OLD.published_by, OLD.retired_at)
      THEN
        NEW.discarded_at := now();
        NEW.discarded_by := v_actor;
        RETURN NEW;
      END IF;
      RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'theme.not_draft';
    END IF;
    IF OLD.status <> 'draft' OR NEW.status NOT IN ('draft', 'published') THEN
      RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'theme.not_draft';
    END IF;

    -- A draft changes under its policies; only theme_publish (or the platform) makes it published.
    NEW.updated_at := now();
    NEW.updated_by := v_actor;
    IF NEW.status = 'published' THEN
      NEW.published_at := now();
      NEW.published_by := v_actor;
    END IF;
  END IF;

  -- Each file is live and of its purpose. FOR SHARE: a soft delete of the file waits for this transaction, and
  -- then its guard sees this version (storage.file_in_use); a delete that came first is seen here.
  FOR v_file IN
    SELECT x.file_id, x.purpose
    FROM (VALUES (NEW.logo_light_file_id, 'logo'), (NEW.logo_dark_file_id, 'logo'),
                 (NEW.login_background_file_id, 'login_background'), (NEW.favicon_file_id, 'favicon'),
                 (NEW.glass_background_file_id, 'glass_background'))
         AS x(file_id, purpose)
    WHERE x.file_id IS NOT NULL
  LOOP
    PERFORM 1 FROM public.stored_files f
    WHERE f.tenant_id = NEW.tenant_id AND f.id = v_file.file_id
      AND f.purpose = v_file.purpose AND f.deleted_at IS NULL
    FOR SHARE;
    IF NOT FOUND THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'theme.file_not_valid';
    END IF;
  END LOOP;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.theme_version_guard() FROM PUBLIC, anon, authenticated, service_role, prisma_app, worker_app;

-- ─── 3. The audit entry and restore carry Glass's background ───────────────

-- As 7e-2a's, with Glass's background ([before, after]). apps/web/src/lib/theme/theme-write.ts builds the same
-- object for a saved draft.
CREATE OR REPLACE FUNCTION public.theme_audit_change(p_old public.theme_versions, p_new public.theme_versions)
RETURNS jsonb
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT jsonb_build_object(
    'preset', jsonb_build_array(coalesce((p_old).preset_id, 'clean'), coalesce((p_new).preset_id, 'clean')),
    'login_brand', jsonb_build_array(coalesce((p_old).login_brand, false), coalesce((p_new).login_brand, false)),
    'logo_light', jsonb_build_array((p_old).logo_light_file_id, (p_new).logo_light_file_id),
    'logo_dark', jsonb_build_array((p_old).logo_dark_file_id, (p_new).logo_dark_file_id),
    'login_background', jsonb_build_array((p_old).login_background_file_id, (p_new).login_background_file_id),
    'favicon', jsonb_build_array((p_old).favicon_file_id, (p_new).favicon_file_id),
    'glass_background', jsonb_build_array((p_old).glass_background_file_id, (p_new).glass_background_file_id),
    'primary', jsonb_build_array((p_old).primary_color, (p_new).primary_color),
    'secondary', jsonb_build_array((p_old).secondary_color, (p_new).secondary_color),
    'font', jsonb_build_array((p_old).font_id, (p_new).font_id));
$$;

REVOKE ALL ON FUNCTION public.theme_audit_change(public.theme_versions, public.theme_versions)
  FROM PUBLIC, anon, authenticated, service_role, prisma_app, worker_app;

-- As 7e-2a's; the copy takes Glass's background too.
CREATE OR REPLACE FUNCTION public.theme_restore(p_version_id uuid, p_expected_published_id uuid)
RETURNS integer
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid;
  v_actor  uuid;
  v_source public.theme_versions;
  v_old    public.theme_versions;
  v_new    public.theme_versions;
BEGIN
  SELECT s.tenant_id, s.actor_id INTO v_tenant, v_actor FROM public.theme_session() s;

  PERFORM 1 FROM public.theme_versions t WHERE t.tenant_id = v_tenant ORDER BY t.version FOR UPDATE;

  SELECT * INTO v_old FROM public.theme_versions t WHERE t.tenant_id = v_tenant AND t.status = 'published';
  IF v_old.id IS DISTINCT FROM p_expected_published_id THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'theme.published_changed';
  END IF;
  -- Only a retired version is restored: not a draft, not the one in force, not a discarded one, not another
  -- tenant's.
  SELECT * INTO v_source FROM public.theme_versions t
  WHERE t.tenant_id = v_tenant AND t.id = p_version_id AND t.status = 'retired';
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'theme.not_restorable';
  END IF;

  UPDATE public.theme_versions t SET status = 'retired'
  WHERE t.tenant_id = v_tenant AND t.id = v_old.id;
  INSERT INTO public.theme_versions AS t (tenant_id, status, preset_id, login_brand, logo_light_file_id,
                                          logo_dark_file_id, login_background_file_id, favicon_file_id,
                                          glass_background_file_id, primary_color, secondary_color, font_id,
                                          restored_from_version)
  VALUES (v_tenant, 'published', v_source.preset_id, v_source.login_brand, v_source.logo_light_file_id,
          v_source.logo_dark_file_id, v_source.login_background_file_id, v_source.favicon_file_id,
          v_source.glass_background_file_id, v_source.primary_color, v_source.secondary_color, v_source.font_id,
          v_source.version)
  RETURNING * INTO v_new;

  PERFORM public.write_audit_log(
    v_tenant, v_actor, 'THEME_UPDATED', 'theme_version', v_new.id::text,
    jsonb_build_object('action', 'restore', 'version', v_new.version, 'restored_from', v_source.version,
                       'retired_version', v_old.version)
      || public.theme_audit_change(v_old, v_new));
  RETURN v_new.version;
END;
$$;

REVOKE ALL ON FUNCTION public.theme_restore(uuid, uuid) FROM PUBLIC, anon, authenticated, service_role, worker_app;
GRANT EXECUTE ON FUNCTION public.theme_restore(uuid, uuid) TO prisma_app;

-- ─── 4. stored_files: a Glass background a version names stays ─────────────

-- 7e-2b's guard (with the email copy and its source); Glass's background joins the files a version names.
CREATE OR REPLACE FUNCTION public.stored_file_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.created_by := public.current_app_user_id();
    IF NEW.created_by IS NULL THEN
      RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'storage.no_session';
    END IF;
    IF NEW.deleted_at IS NOT NULL OR NEW.deleted_by IS NOT NULL OR NEW.purged_at IS NOT NULL THEN
      RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'storage.file_frozen';
    END IF;
    -- PR 7e-2b: a copy is made from a live logo of its tenant (never from a copy). The lock keeps the source from
    -- being deleted until this insert commits, so a copy never outlives its source.
    IF NEW.source_file_id IS NOT NULL THEN
      PERFORM 1 FROM public.stored_files s
      WHERE s.tenant_id = NEW.tenant_id AND s.id = NEW.source_file_id AND s.purpose = 'logo' AND s.deleted_at IS NULL
      FOR SHARE;
      IF NOT FOUND THEN
        RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'storage.copy_source_invalid';
      END IF;
    END IF;
    NEW.created_at := now();
    RETURN NEW;
  END IF;

  IF (NEW.id, NEW.tenant_id, NEW.purpose, NEW.content_type, NEW.byte_size, NEW.width, NEW.height, NEW.sha256,
      NEW.created_at, NEW.created_by, NEW.source_file_id)
     IS DISTINCT FROM
     (OLD.id, OLD.tenant_id, OLD.purpose, OLD.content_type, OLD.byte_size, OLD.width, OLD.height, OLD.sha256,
      OLD.created_at, OLD.created_by, OLD.source_file_id) THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'storage.file_frozen';
  END IF;

  IF OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL THEN
    -- PR 7c: a file that any theme version names (draft, published or retired) stays, so a restore finds it.
    IF EXISTS (
      SELECT 1 FROM public.theme_versions v
      WHERE v.tenant_id = OLD.tenant_id
        AND OLD.id IN (v.logo_light_file_id, v.logo_dark_file_id, v.login_background_file_id, v.favicon_file_id,
                       v.glass_background_file_id)
    ) THEN
      RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'storage.file_in_use';
    END IF;
    -- PR 7e-2b: a copy goes with its source (stored_file_copy_follows), never alone.
    IF OLD.source_file_id IS NOT NULL AND EXISTS (
      SELECT 1 FROM public.stored_files s
      WHERE s.tenant_id = OLD.tenant_id AND s.id = OLD.source_file_id AND s.deleted_at IS NULL
    ) THEN
      RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'storage.copy_follows_source';
    END IF;
    NEW.deleted_at := now();
    NEW.deleted_by := public.current_app_user_id();
    IF NEW.deleted_by IS NULL THEN
      RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'storage.no_session';
    END IF;
  ELSIF (NEW.deleted_at, NEW.deleted_by) IS DISTINCT FROM (OLD.deleted_at, OLD.deleted_by) THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'storage.file_frozen';
  END IF;

  IF NEW.purged_at IS DISTINCT FROM OLD.purged_at THEN
    IF OLD.purged_at IS NOT NULL OR OLD.deleted_at IS NULL OR NEW.purged_at IS NULL THEN
      RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'storage.file_frozen';
    END IF;
    NEW.purged_at := now();
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.stored_file_guard() FROM PUBLIC, anon, authenticated, service_role, prisma_app, worker_app;

-- ─── 5. What every page of a session reads, and what /api/brand serves ─────

-- 7e-2a's, with Glass's background at the end (id and hash), and only when the published preset is Glass: with
-- any other preset both are NULL, so no page learns that the version names one.
DROP FUNCTION public.tenant_theme(uuid);
CREATE FUNCTION public.tenant_theme(p_tenant_id uuid)
RETURNS TABLE (preset_id text, primary_color text, secondary_color text, font_id text, tenant_name text,
               logo_light_file_id uuid, logo_light_sha256 text, logo_light_width integer, logo_light_height integer,
               logo_dark_file_id uuid, logo_dark_sha256 text, logo_dark_width integer, logo_dark_height integer,
               favicon_file_id uuid, favicon_sha256 text,
               glass_background_file_id uuid, glass_background_sha256 text)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT v.preset_id, v.primary_color, v.secondary_color, v.font_id, t.name,
         ll.id, ll.sha256, ll.width, ll.height, ld.id, ld.sha256, ld.width, ld.height, fv.id, fv.sha256,
         gb.id, gb.sha256
  FROM public.theme_versions v
  JOIN public.tenants t ON t.id = v.tenant_id
  LEFT JOIN public.stored_files ll ON ll.tenant_id = v.tenant_id AND ll.id = v.logo_light_file_id AND ll.deleted_at IS NULL
  LEFT JOIN public.stored_files ld ON ld.tenant_id = v.tenant_id AND ld.id = v.logo_dark_file_id AND ld.deleted_at IS NULL
  LEFT JOIN public.stored_files fv ON fv.tenant_id = v.tenant_id AND fv.id = v.favicon_file_id AND fv.deleted_at IS NULL
  LEFT JOIN public.stored_files gb ON gb.tenant_id = v.tenant_id AND gb.id = v.glass_background_file_id
                                  AND gb.deleted_at IS NULL AND v.preset_id = 'glass'
  WHERE v.tenant_id = p_tenant_id AND v.status = 'published';
$$;

REVOKE ALL ON FUNCTION public.tenant_theme(uuid) FROM PUBLIC, anon, authenticated, service_role, worker_app;
GRANT EXECUTE ON FUNCTION public.tenant_theme(uuid) TO prisma_app;

-- One of the published version's logos, its favicon or, while its preset is Glass, its Glass background, by id and
-- hash, for the session's tenant: what /api/brand/<id>/<sha256> serves to any session of the tenant (AAL1 or
-- AAL2). The tenant comes from the verified token on the server, never from the request. Not the login's
-- background: only the login shows it. With another published preset the Glass background is no row here, the
-- same answer as for a file that does not exist, a draft's or another tenant's.
CREATE OR REPLACE FUNCTION public.tenant_brand_file(p_tenant_id uuid, p_file_id uuid, p_sha256 text)
RETURNS TABLE (key text, content_type text, byte_size integer, sha256 text)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT f.key, f.content_type, f.byte_size, f.sha256
  FROM public.tenants t
  JOIN public.theme_versions v ON v.tenant_id = t.id AND v.status = 'published'
  JOIN public.stored_files f ON f.tenant_id = t.id AND f.id = p_file_id AND f.sha256 = p_sha256 AND f.deleted_at IS NULL
  WHERE t.id = p_tenant_id AND t.suspended_at IS NULL
    AND (p_file_id IN (v.logo_light_file_id, v.logo_dark_file_id, v.favicon_file_id)
         OR (v.preset_id = 'glass' AND p_file_id = v.glass_background_file_id));
$$;

REVOKE ALL ON FUNCTION public.tenant_brand_file(uuid, uuid, text) FROM PUBLIC, anon, authenticated, service_role, worker_app;
GRANT EXECUTE ON FUNCTION public.tenant_brand_file(uuid, uuid, text) TO prisma_app;

-- ─── 6. The proof ───────────────────────────────────────────────────────────

DO $$
DECLARE
  v_role text;
  v_fn   text;
  v_def  text;
BEGIN
  FOREACH v_fn IN ARRAY ARRAY['theme_versions', 'stored_files'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_class WHERE oid = ('public.' || v_fn)::regclass AND relrowsecurity AND relforcerowsecurity) THEN
      RAISE EXCEPTION 'D18: % must have RLS enabled and forced', v_fn;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = v_fn
               AND permissive = 'PERMISSIVE' AND cmd IN ('DELETE', 'ALL')) THEN
      RAISE EXCEPTION 'D18: % takes no permissive DELETE or ALL policy', v_fn;
    END IF;
    FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated', 'worker_app'] LOOP
      IF has_table_privilege(v_role, 'public.' || v_fn, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
         OR has_any_column_privilege(v_role, 'public.' || v_fn, 'SELECT, INSERT, UPDATE, REFERENCES') THEN
        RAISE EXCEPTION 'D18: % holds a privilege on %', v_role, v_fn;
      END IF;
    END LOOP;
    -- service_role reads every tenant's rows and writes nothing, the new column included.
    IF has_table_privilege('service_role', 'public.' || v_fn, 'INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
       OR has_any_column_privilege('service_role', 'public.' || v_fn, 'INSERT, UPDATE, REFERENCES') THEN
      RAISE EXCEPTION 'D18: service_role holds a write privilege on %', v_fn;
    END IF;
  END LOOP;

  -- prisma_app writes a draft's Glass background, never its status; no one else writes the column.
  IF NOT has_column_privilege('prisma_app', 'public.theme_versions', 'glass_background_file_id', 'INSERT')
     OR NOT has_column_privilege('prisma_app', 'public.theme_versions', 'glass_background_file_id', 'UPDATE') THEN
    RAISE EXCEPTION 'D18: prisma_app must write theme_versions.glass_background_file_id';
  END IF;
  IF has_column_privilege('prisma_app', 'public.theme_versions', 'status', 'INSERT')
     OR has_column_privilege('prisma_app', 'public.theme_versions', 'status', 'UPDATE') THEN
    RAISE EXCEPTION 'D18: prisma_app writes theme_versions.status';
  END IF;

  -- stored_files already takes the purpose and bounds it to 4 MiB and 3840 x 2160 px (the ELSE of its limits).
  SELECT pg_get_constraintdef(c.oid) INTO v_def FROM pg_constraint c
  WHERE c.conrelid = 'public.stored_files'::regclass AND c.conname = 'stored_files_purpose_check';
  IF v_def IS NULL OR position('glass_background' IN v_def) = 0 THEN
    RAISE EXCEPTION 'D18: stored_files_purpose_check must take glass_background';
  END IF;
  SELECT pg_get_constraintdef(c.oid) INTO v_def FROM pg_constraint c
  WHERE c.conrelid = 'public.stored_files'::regclass AND c.conname = 'stored_files_limits_check';
  IF v_def IS NULL OR position('4194304' IN v_def) = 0 OR position('3840' IN v_def) = 0 OR position('2160' IN v_def) = 0 THEN
    RAISE EXCEPTION 'D18: stored_files_limits_check must bound a background to 4 MiB and 3840 x 2160 px';
  END IF;

  -- Every function that lists a version's files names the new column, and the guard of stored_files keeps the
  -- rules of the email copy (PR 7e-2b).
  FOREACH v_fn IN ARRAY ARRAY['theme_version_guard', 'theme_audit_change', 'theme_restore', 'stored_file_guard',
                              'tenant_theme', 'tenant_brand_file'] LOOP
    SELECT p.prosrc INTO v_def FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = v_fn;
    IF v_def IS NULL OR position('glass_background' IN v_def) = 0 THEN
      RAISE EXCEPTION 'D18: % must name the Glass background', v_fn;
    END IF;
  END LOOP;
  SELECT p.prosrc INTO v_def FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = 'stored_file_guard';
  IF position('storage.copy_follows_source' IN v_def) = 0 OR position('storage.copy_source_invalid' IN v_def) = 0 THEN
    RAISE EXCEPTION 'D18: stored_file_guard must keep the rules of the email copy';
  END IF;
  -- Only while the published preset is Glass.
  FOREACH v_fn IN ARRAY ARRAY['tenant_theme', 'tenant_brand_file'] LOOP
    SELECT p.prosrc INTO v_def FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = v_fn;
    IF position('preset_id = ''glass''' IN v_def) = 0 THEN
      RAISE EXCEPTION 'D18: % must give the Glass background only while the published preset is Glass', v_fn;
    END IF;
  END LOOP;
  -- The login, the emails and the PDFs never show it.
  FOREACH v_fn IN ARRAY ARRAY['login_brand', 'login_brand_file', 'email_branding', 'email_logo'] LOOP
    SELECT p.prosrc INTO v_def FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = v_fn;
    IF v_def IS NULL OR position('glass_background' IN v_def) > 0 THEN
      RAISE EXCEPTION 'D18: % must not name the Glass background', v_fn;
    END IF;
  END LOOP;

  IF EXISTS (
    SELECT 1 FROM pg_proc p JOIN pg_roles r ON r.oid = p.proowner
    WHERE p.pronamespace = 'public'::regnamespace
      AND p.proname IN ('theme_version_guard', 'theme_restore', 'stored_file_guard', 'tenant_theme', 'tenant_brand_file')
      -- coalesce: a function without any setting has a NULL proconfig, which would pass unseen.
      AND (NOT p.prosecdef OR NOT coalesce(p.proconfig @> ARRAY['search_path=""'], false) OR NOT (r.rolbypassrls OR r.rolsuper))
  ) THEN
    RAISE EXCEPTION 'D18: the theme functions are SECURITY DEFINER, with an empty search_path and an owner that bypasses RLS';
  END IF;
  -- D77: postgres owns them, as every function of public.
  IF EXISTS (
    SELECT 1 FROM pg_proc p JOIN pg_roles r ON r.oid = p.proowner
    WHERE p.pronamespace = 'public'::regnamespace
      AND p.proname IN ('theme_version_guard', 'theme_audit_change', 'theme_restore', 'stored_file_guard', 'tenant_theme',
                        'tenant_brand_file')
      AND r.rolname <> 'postgres'
  ) THEN
    RAISE EXCEPTION 'D77: postgres must own the theme functions';
  END IF;
  FOREACH v_fn IN ARRAY ARRAY['public.tenant_theme(uuid)', 'public.tenant_brand_file(uuid, uuid, text)',
                              'public.theme_restore(uuid, uuid)'] LOOP
    FOREACH v_role IN ARRAY ARRAY['public', 'anon', 'authenticated', 'service_role', 'worker_app'] LOOP
      IF has_function_privilege(v_role, v_fn, 'EXECUTE') THEN
        RAISE EXCEPTION 'D18: % may execute %', v_role, v_fn;
      END IF;
    END LOOP;
    IF NOT has_function_privilege('prisma_app', v_fn, 'EXECUTE') THEN
      RAISE EXCEPTION 'D18: prisma_app must execute %', v_fn;
    END IF;
  END LOOP;
  FOREACH v_role IN ARRAY ARRAY['public', 'anon', 'authenticated', 'service_role', 'prisma_app', 'worker_app'] LOOP
    IF has_function_privilege(v_role, 'public.stored_file_guard()', 'EXECUTE')
       OR has_function_privilege(v_role, 'public.theme_version_guard()', 'EXECUTE')
       OR has_function_privilege(v_role, 'public.theme_audit_change(public.theme_versions, public.theme_versions)', 'EXECUTE') THEN
      RAISE EXCEPTION 'D18: % may execute a theme guard or the audit change', v_role;
    END IF;
  END LOOP;
END;
$$;

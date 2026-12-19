-- D18 (Phase 11 PR 7c): versions of a tenant's theme, the key
-- admin.manage_theme, and the branded login (the user's answers 1 to 7 of
-- 2026-12-18 and 2026-12-19, ROADMAP).
--
-- theme_versions: one row per version of the tenant's theme: draft, published
-- or retired; one draft and one published version per tenant. With no
-- published version every page gets Scalia's Clean. 7c's version holds the
-- preset, the login opt-in (off by default, answer 13 of PR 7) and up to three
-- stored files (D75): the light and dark logos and the login background. The
-- editor of colors and fonts is 7d; the upload screen, 7e.
--
-- Writers and readers:
-- - Only holders of admin.manage_theme (view or edit) read the table, through
--   prisma_app; besides them, the platform's service_role, as on every tenant
--   table. The Data API reads nothing. Every page reads the published preset
--   through tenant_theme(); the login reads its brand through login_brand().
-- - prisma_app writes the draft, with the key (edit) and AAL2, by an explicit
--   column list: never a version number (the guard assigns it), a status or a
--   stamp. No role deletes (a RESTRICTIVE USING (false) DELETE policy). 7c has
--   no «Descartar borrador» (answer 5): a draft is edited or published.
-- - A published or retired version never changes, for every role, the owner
--   and SECURITY DEFINER functions included: the guard refuses any change but
--   retiring a published version.
-- - theme_publish publishes the draft and retires the published version;
--   theme_restore publishes a copy of an older version K as a new version
--   N + 1 (K stays as it was, the draft is not touched); theme_reset retires
--   the published version, so Clean applies again. Each writes one
--   THEME_UPDATED. SECURITY DEFINER with an empty search_path; each checks the
--   tenant, the key (edit) and requesting_aal2() itself, and only prisma_app
--   may execute them. Their owner bypasses RLS, so every statement in them
--   filters by the tenant.
-- - A stored file that any version names cannot be soft-deleted
--   (storage.file_in_use), so the worker never purges it (D75: «PR 7c decides
--   when a theme version's images are deleted»: never, while a version names
--   them). Writing stored_files now also asks for admin.manage_theme (edit),
--   by RESTRICTIVE policies (D75).
--
-- The key: «Administrar tema», levels view and edit, category admin, module
-- platform. It does not require the Admin Center (answer 10 of PR 7: someone
-- with only this key uses «Tema» without the rest of the Admin Center), so RBP
-- safeguard 4 does not count it. Edit for the roles named Owner and HR
-- Administrator, here for the existing tenants, in create-tenant.ts for new
-- ones and in seed.sql for the demo tenant, before any policy asks for it.

-- ─── 1. The key ─────────────────────────────────────────────────────────────

INSERT INTO public.rbp_permission_catalog (key, action, module, category, requires_admin_center, sensitive) VALUES
  ('admin.manage_theme', 'view', 'platform', 'admin', false, false),
  ('admin.manage_theme', 'edit', 'platform', 'admin', false, false);

-- backfill:begin
INSERT INTO public.role_permissions (tenant_id, role_id, permission_key, action)
SELECT pr.tenant_id, pr.id, 'admin.manage_theme', 'edit'::public.rbp_action
FROM public.permission_roles pr
WHERE pr.deleted_at IS NULL
  AND pr.name IN ('Owner', 'HR Administrator')
  AND NOT EXISTS (
    SELECT 1 FROM public.role_permissions mine
    WHERE mine.role_id = pr.id AND mine.permission_key = 'admin.manage_theme'
      AND mine.action = 'edit' AND mine.deleted_at IS NULL
  );
-- backfill:end

-- ─── 2. Table ───────────────────────────────────────────────────────────────

CREATE TABLE public.theme_versions (
  id                       uuid        NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  tenant_id                uuid        NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  version                  integer     NOT NULL,
  status                   text        NOT NULL DEFAULT 'draft',
  preset_id                text        NOT NULL DEFAULT 'clean',
  login_brand              boolean     NOT NULL DEFAULT false,
  logo_light_file_id       uuid,
  logo_dark_file_id        uuid,
  login_background_file_id uuid,
  restored_from_version    integer,
  created_at               timestamptz NOT NULL DEFAULT now(),
  created_by               uuid,
  updated_at               timestamptz NOT NULL DEFAULT now(),
  updated_by               uuid,
  published_at             timestamptz,
  published_by             uuid,
  retired_at               timestamptz,
  CONSTRAINT theme_versions_status_check CHECK (status IN ('draft', 'published', 'retired')),
  CONSTRAINT theme_versions_version_check CHECK (version >= 1),
  -- PRESET_IDS of apps/web/src/lib/theme/tokens.ts (theme-versions.test.ts compares them).
  CONSTRAINT theme_versions_preset_check CHECK (preset_id IN ('clean', 'glass', 'soft', 'midnight', 'editorial', 'bento')),
  CONSTRAINT theme_versions_published_stamp CHECK ((status = 'draft') = (published_at IS NULL)),
  CONSTRAINT theme_versions_retired_stamp CHECK ((status = 'retired') = (retired_at IS NOT NULL)),
  CONSTRAINT theme_versions_restored_before CHECK (restored_from_version IS NULL OR restored_from_version < version),
  CONSTRAINT theme_versions_tenant_id_key UNIQUE (tenant_id, id),
  CONSTRAINT theme_versions_version_key UNIQUE (tenant_id, version),
  -- NO ACTION: a file a version names stays (the guard of stored_files refuses its soft delete as well).
  CONSTRAINT theme_versions_logo_light_fkey FOREIGN KEY (tenant_id, logo_light_file_id) REFERENCES public.stored_files(tenant_id, id),
  CONSTRAINT theme_versions_logo_dark_fkey FOREIGN KEY (tenant_id, logo_dark_file_id) REFERENCES public.stored_files(tenant_id, id),
  CONSTRAINT theme_versions_login_background_fkey FOREIGN KEY (tenant_id, login_background_file_id) REFERENCES public.stored_files(tenant_id, id),
  CONSTRAINT theme_versions_restored_from_fkey FOREIGN KEY (tenant_id, restored_from_version) REFERENCES public.theme_versions(tenant_id, version),
  CONSTRAINT theme_versions_created_by_fkey FOREIGN KEY (tenant_id, created_by) REFERENCES public.users(tenant_id, id),
  CONSTRAINT theme_versions_updated_by_fkey FOREIGN KEY (tenant_id, updated_by) REFERENCES public.users(tenant_id, id),
  CONSTRAINT theme_versions_published_by_fkey FOREIGN KEY (tenant_id, published_by) REFERENCES public.users(tenant_id, id)
);

CREATE UNIQUE INDEX theme_versions_one_draft_key ON public.theme_versions (tenant_id) WHERE status = 'draft';
CREATE UNIQUE INDEX theme_versions_one_published_key ON public.theme_versions (tenant_id) WHERE status = 'published';
CREATE INDEX idx_theme_versions_logo_light ON public.theme_versions (tenant_id, logo_light_file_id);
CREATE INDEX idx_theme_versions_logo_dark ON public.theme_versions (tenant_id, logo_dark_file_id);
CREATE INDEX idx_theme_versions_login_background ON public.theme_versions (tenant_id, login_background_file_id);
CREATE INDEX idx_theme_versions_restored_from ON public.theme_versions (tenant_id, restored_from_version);
CREATE INDEX idx_theme_versions_created_by ON public.theme_versions (tenant_id, created_by);
CREATE INDEX idx_theme_versions_updated_by ON public.theme_versions (tenant_id, updated_by);
CREATE INDEX idx_theme_versions_published_by ON public.theme_versions (tenant_id, published_by);

COMMENT ON TABLE public.theme_versions IS
  'D18 (PR 7c): versions of a tenant''s theme (draft, published, retired): the preset, the login opt-in and the logo and login background files; every page reads only the published version.';

-- ─── 3. Guard ───────────────────────────────────────────────────────────────

CREATE FUNCTION public.theme_version_guard()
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
              NEW.updated_at, NEW.updated_by, NEW.published_at, NEW.published_by)
             IS NOT DISTINCT FROM
             (OLD.preset_id, OLD.login_brand, OLD.logo_light_file_id, OLD.logo_dark_file_id, OLD.login_background_file_id,
              OLD.updated_at, OLD.updated_by, OLD.published_at, OLD.published_by)
      THEN
        NEW.retired_at := now();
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
                 (NEW.login_background_file_id, 'login_background')) AS x(file_id, purpose)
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

CREATE TRIGGER theme_versions_guard BEFORE INSERT OR UPDATE ON public.theme_versions
  FOR EACH ROW EXECUTE FUNCTION public.theme_version_guard();

REVOKE ALL ON FUNCTION public.theme_version_guard() FROM PUBLIC, anon, authenticated, service_role, prisma_app;

-- ─── 4. Row level security and privileges ───────────────────────────────────

ALTER TABLE public.theme_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.theme_versions FORCE ROW LEVEL SECURITY;

-- service_role reads every tenant's rows, as every tenant table, and writes nothing. No grant to anon,
-- authenticated or worker_app.
REVOKE ALL ON public.theme_versions FROM PUBLIC, anon, authenticated, service_role, prisma_app, worker_app;
GRANT SELECT ON public.theme_versions TO prisma_app, service_role;
GRANT INSERT (tenant_id, preset_id, login_brand, logo_light_file_id, logo_dark_file_id, login_background_file_id)
  ON public.theme_versions TO prisma_app;
GRANT UPDATE (preset_id, login_brand, logo_light_file_id, logo_dark_file_id, login_background_file_id)
  ON public.theme_versions TO prisma_app;

CREATE POLICY theme_versions_select ON public.theme_versions FOR SELECT TO prisma_app
  USING (
    tenant_id = (SELECT public.requesting_tenant_id())
    AND ((SELECT public.rbp_has_permission('admin.manage_theme', 'view'))
         OR (SELECT public.rbp_has_permission('admin.manage_theme', 'edit')))
  );
CREATE POLICY theme_versions_insert ON public.theme_versions FOR INSERT TO prisma_app
  WITH CHECK (
    tenant_id = (SELECT public.requesting_tenant_id())
    AND status = 'draft'
    AND (SELECT public.rbp_has_permission('admin.manage_theme', 'edit'))
    AND (SELECT public.requesting_aal2())
  );
CREATE POLICY theme_versions_update ON public.theme_versions FOR UPDATE TO prisma_app
  USING (
    tenant_id = (SELECT public.requesting_tenant_id())
    AND status = 'draft'
    AND (SELECT public.rbp_has_permission('admin.manage_theme', 'edit'))
    AND (SELECT public.requesting_aal2())
  )
  WITH CHECK (
    tenant_id = (SELECT public.requesting_tenant_id())
    AND status = 'draft'
    AND (SELECT public.rbp_has_permission('admin.manage_theme', 'edit'))
    AND (SELECT public.requesting_aal2())
  );
-- Whatever permissive policy a later migration adds, a write still needs the key (edit) and AAL2.
CREATE POLICY theme_versions_rbp_insert ON public.theme_versions AS RESTRICTIVE FOR INSERT TO prisma_app
  WITH CHECK ((SELECT public.rbp_has_permission('admin.manage_theme', 'edit')) AND (SELECT public.requesting_aal2()));
CREATE POLICY theme_versions_rbp_update ON public.theme_versions AS RESTRICTIVE FOR UPDATE TO prisma_app
  USING ((SELECT public.rbp_has_permission('admin.manage_theme', 'edit')) AND (SELECT public.requesting_aal2()))
  WITH CHECK ((SELECT public.rbp_has_permission('admin.manage_theme', 'edit')) AND (SELECT public.requesting_aal2()));
CREATE POLICY no_hard_delete_authenticated ON public.theme_versions
  AS RESTRICTIVE FOR DELETE TO authenticated, prisma_app, service_role USING (false);

-- ─── 5. Publish, restore and back to Clean ──────────────────────────────────
-- Every version of the tenant is locked in version order, so two of these
-- never wait on each other in a cycle.

-- Who may change the published theme: the tenant's session, with the key (edit) and AAL2.
CREATE FUNCTION public.theme_session()
RETURNS TABLE (tenant_id uuid, actor_id uuid)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  -- A pooled connection keeps an empty setting after a transaction that set claims: no session.
  IF nullif(current_setting('request.jwt.claims', true), '') IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'theme.no_session';
  END IF;
  tenant_id := public.requesting_tenant_id();
  actor_id := public.current_app_user_id();
  IF tenant_id IS NULL OR actor_id IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'theme.no_session';
  END IF;
  IF NOT public.rbp_has_permission('admin.manage_theme', 'edit') THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'theme.not_allowed';
  END IF;
  IF NOT public.requesting_aal2() THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'theme.aal2_required';
  END IF;
  RETURN NEXT;
END;
$$;

REVOKE ALL ON FUNCTION public.theme_session() FROM PUBLIC, anon, authenticated, service_role, prisma_app;

-- The audit entry's change: each value as [before, after]; a null version is Clean, with nothing else.
CREATE FUNCTION public.theme_audit_change(p_old public.theme_versions, p_new public.theme_versions)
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
    'login_background', jsonb_build_array((p_old).login_background_file_id, (p_new).login_background_file_id));
$$;

REVOKE ALL ON FUNCTION public.theme_audit_change(public.theme_versions, public.theme_versions)
  FROM PUBLIC, anon, authenticated, service_role, prisma_app;

-- expected_updated_at is the draft the administrator reviewed: any change since then refuses.
CREATE FUNCTION public.theme_publish(p_draft_id uuid, p_expected_updated_at timestamptz)
RETURNS integer
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid;
  v_actor  uuid;
  v_draft  public.theme_versions;
  v_old    public.theme_versions;
BEGIN
  SELECT s.tenant_id, s.actor_id INTO v_tenant, v_actor FROM public.theme_session() s;

  PERFORM 1 FROM public.theme_versions t WHERE t.tenant_id = v_tenant ORDER BY t.version FOR UPDATE;

  -- Missing and another tenant's give the same answer (D21).
  SELECT * INTO v_draft FROM public.theme_versions t WHERE t.tenant_id = v_tenant AND t.id = p_draft_id;
  IF NOT FOUND OR v_draft.status <> 'draft' THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'theme.not_draft';
  END IF;
  IF v_draft.updated_at IS DISTINCT FROM p_expected_updated_at THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'theme.draft_changed';
  END IF;

  -- Retire first: one published version per tenant (theme_versions_one_published_key).
  UPDATE public.theme_versions t SET status = 'retired'
  WHERE t.tenant_id = v_tenant AND t.status = 'published'
  RETURNING * INTO v_old;
  UPDATE public.theme_versions t SET status = 'published'
  WHERE t.tenant_id = v_tenant AND t.id = v_draft.id
  RETURNING * INTO v_draft;

  PERFORM public.write_audit_log(
    v_tenant, v_actor, 'THEME_UPDATED', 'theme_version', v_draft.id::text,
    jsonb_build_object('action', 'publish', 'version', v_draft.version, 'retired_version', v_old.version)
      || public.theme_audit_change(v_old, v_draft));
  RETURN v_draft.version;
END;
$$;

-- expected_published_id is the published version the administrator saw (null: none); if another took its
-- place, it refuses. K (p_version_id) stays as it was; the copy is a new version, published, and the draft is
-- kept.
CREATE FUNCTION public.theme_restore(p_version_id uuid, p_expected_published_id uuid)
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
  -- Only a retired version is restored: not a draft, not the one in force, not another tenant's.
  SELECT * INTO v_source FROM public.theme_versions t
  WHERE t.tenant_id = v_tenant AND t.id = p_version_id AND t.status = 'retired';
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'theme.not_restorable';
  END IF;

  UPDATE public.theme_versions t SET status = 'retired'
  WHERE t.tenant_id = v_tenant AND t.id = v_old.id;
  INSERT INTO public.theme_versions AS t (tenant_id, status, preset_id, login_brand, logo_light_file_id,
                                          logo_dark_file_id, login_background_file_id, restored_from_version)
  VALUES (v_tenant, 'published', v_source.preset_id, v_source.login_brand, v_source.logo_light_file_id,
          v_source.logo_dark_file_id, v_source.login_background_file_id, v_source.version)
  RETURNING * INTO v_new;

  PERFORM public.write_audit_log(
    v_tenant, v_actor, 'THEME_UPDATED', 'theme_version', v_new.id::text,
    jsonb_build_object('action', 'restore', 'version', v_new.version, 'restored_from', v_source.version,
                       'retired_version', v_old.version)
      || public.theme_audit_change(v_old, v_new));
  RETURN v_new.version;
END;
$$;

-- expected_published_id as in theme_restore; the draft is kept.
CREATE FUNCTION public.theme_reset(p_expected_published_id uuid)
RETURNS integer
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid;
  v_actor  uuid;
  v_old    public.theme_versions;
BEGIN
  SELECT s.tenant_id, s.actor_id INTO v_tenant, v_actor FROM public.theme_session() s;

  PERFORM 1 FROM public.theme_versions t WHERE t.tenant_id = v_tenant ORDER BY t.version FOR UPDATE;

  SELECT * INTO v_old FROM public.theme_versions t WHERE t.tenant_id = v_tenant AND t.status = 'published';
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'theme.not_published';
  END IF;
  IF v_old.id IS DISTINCT FROM p_expected_published_id THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'theme.published_changed';
  END IF;

  UPDATE public.theme_versions t SET status = 'retired' WHERE t.tenant_id = v_tenant AND t.id = v_old.id;

  PERFORM public.write_audit_log(
    v_tenant, v_actor, 'THEME_UPDATED', 'theme_version', v_old.id::text,
    jsonb_build_object('action', 'reset', 'retired_version', v_old.version)
      || public.theme_audit_change(v_old, NULL::public.theme_versions));
  RETURN v_old.version;
END;
$$;

REVOKE ALL ON FUNCTION public.theme_publish(uuid, timestamptz) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.theme_publish(uuid, timestamptz) TO prisma_app;
REVOKE ALL ON FUNCTION public.theme_restore(uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.theme_restore(uuid, uuid) TO prisma_app;
REVOKE ALL ON FUNCTION public.theme_reset(uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.theme_reset(uuid) TO prisma_app;

-- ─── 6. The preset every page of a tenant gets ──────────────────────────────
-- The published version's preset, or null (Clean). As tenant_time_zone (D42): the server passes the tenant of
-- the session's claims.

CREATE FUNCTION public.tenant_theme(p_tenant_id uuid)
RETURNS TABLE (preset_id text)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT v.preset_id FROM public.theme_versions v WHERE v.tenant_id = p_tenant_id AND v.status = 'published';
$$;

REVOKE ALL ON FUNCTION public.tenant_theme(uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.tenant_theme(uuid) TO prisma_app;

-- ─── 7. The branded login (answers 1, 3, 6 and 7) ───────────────────────────
-- Before a session, by the subdomain's slug only (never the company code). Both return no row unless the tenant
-- exists, is not suspended, has a published version and that version has the opt-in: the four cases look the
-- same (D62). A draft's opt-in never counts.

CREATE FUNCTION public.login_brand(p_slug text)
RETURNS TABLE (tenant_name text, preset_id text,
               logo_light_file_id uuid, logo_light_sha256 text,
               logo_dark_file_id uuid, logo_dark_sha256 text,
               login_background_file_id uuid, login_background_sha256 text)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT t.name, v.preset_id, ll.id, ll.sha256, ld.id, ld.sha256, bg.id, bg.sha256
  FROM public.tenants t
  JOIN public.theme_versions v ON v.tenant_id = t.id AND v.status = 'published' AND v.login_brand
  LEFT JOIN public.stored_files ll ON ll.tenant_id = t.id AND ll.id = v.logo_light_file_id AND ll.deleted_at IS NULL
  LEFT JOIN public.stored_files ld ON ld.tenant_id = t.id AND ld.id = v.logo_dark_file_id AND ld.deleted_at IS NULL
  LEFT JOIN public.stored_files bg ON bg.tenant_id = t.id AND bg.id = v.login_background_file_id AND bg.deleted_at IS NULL
  WHERE t.slug = p_slug AND t.suspended_at IS NULL;
$$;

-- One of the published version's three files, by id and hash: what /login/brand/<id>/<sha256> serves.
CREATE FUNCTION public.login_brand_file(p_slug text, p_file_id uuid, p_sha256 text)
RETURNS TABLE (tenant_id uuid, key text, content_type text, byte_size integer, sha256 text)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT f.tenant_id, f.key, f.content_type, f.byte_size, f.sha256
  FROM public.tenants t
  JOIN public.theme_versions v ON v.tenant_id = t.id AND v.status = 'published' AND v.login_brand
  JOIN public.stored_files f ON f.tenant_id = t.id AND f.id = p_file_id AND f.sha256 = p_sha256 AND f.deleted_at IS NULL
  WHERE t.slug = p_slug AND t.suspended_at IS NULL
    AND p_file_id IN (v.logo_light_file_id, v.logo_dark_file_id, v.login_background_file_id);
$$;

REVOKE ALL ON FUNCTION public.login_brand(text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.login_brand(text) TO prisma_app;
REVOKE ALL ON FUNCTION public.login_brand_file(text, uuid, text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.login_brand_file(text, uuid, text) TO prisma_app;

-- ─── 8. stored_files: the key, and a file in use ────────────────────────────

-- D75: «PR 7c narrows the writes to admin.manage_theme (edit) with a RESTRICTIVE policy».
CREATE POLICY stored_files_rbp_insert ON public.stored_files AS RESTRICTIVE FOR INSERT TO prisma_app
  WITH CHECK ((SELECT public.rbp_has_permission('admin.manage_theme', 'edit')));
CREATE POLICY stored_files_rbp_update ON public.stored_files AS RESTRICTIVE FOR UPDATE TO prisma_app
  USING ((SELECT public.rbp_has_permission('admin.manage_theme', 'edit')))
  WITH CHECK ((SELECT public.rbp_has_permission('admin.manage_theme', 'edit')));

-- 7a's guard, and a soft delete of a file that a version names is refused.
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
    NEW.created_at := now();
    RETURN NEW;
  END IF;

  IF (NEW.id, NEW.tenant_id, NEW.purpose, NEW.content_type, NEW.byte_size, NEW.width, NEW.height, NEW.sha256,
      NEW.created_at, NEW.created_by)
     IS DISTINCT FROM
     (OLD.id, OLD.tenant_id, OLD.purpose, OLD.content_type, OLD.byte_size, OLD.width, OLD.height, OLD.sha256,
      OLD.created_at, OLD.created_by) THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'storage.file_frozen';
  END IF;

  IF OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL THEN
    -- PR 7c: a file that any theme version names (draft, published or retired) stays, so a restore finds it.
    IF EXISTS (
      SELECT 1 FROM public.theme_versions v
      WHERE v.tenant_id = OLD.tenant_id
        AND OLD.id IN (v.logo_light_file_id, v.logo_dark_file_id, v.login_background_file_id)
    ) THEN
      RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'storage.file_in_use';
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

REVOKE ALL ON FUNCTION public.stored_file_guard() FROM PUBLIC, anon, authenticated, service_role, prisma_app;

-- ─── 9. The proof ───────────────────────────────────────────────────────────

DO $$
DECLARE
  v_levels  text;
  v_missing text;
  v_bad     text;
  v_role    text;
  v_fn      text;
BEGIN
  -- The key: both levels, outside the Admin Center; every Owner and HR Administrator role holds edit; safeguard 4.
  SELECT string_agg(c.action::text || ':' || c.requires_admin_center, ', ' ORDER BY c.action::text)
  INTO v_levels FROM public.rbp_permission_catalog c WHERE c.key = 'admin.manage_theme';
  IF v_levels IS DISTINCT FROM 'edit:false, view:false' THEN
    RAISE EXCEPTION 'D18: admin.manage_theme in the catalog with %, not view and edit without the Admin Center', coalesce(v_levels, 'no level');
  END IF;
  SELECT string_agg(pr.tenant_id::text || ' ' || pr.name, '; ') INTO v_missing
  FROM public.permission_roles pr
  WHERE pr.deleted_at IS NULL AND pr.name IN ('Owner', 'HR Administrator')
    AND NOT EXISTS (
      SELECT 1 FROM public.role_permissions mine
      WHERE mine.role_id = pr.id AND mine.permission_key = 'admin.manage_theme'
        AND mine.action = 'edit' AND mine.deleted_at IS NULL);
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION 'D18: roles without admin.manage_theme (edit): %', v_missing;
  END IF;
  SELECT string_agg(pr.tenant_id::text || ' ' || pr.name || ': ' || public.rbp_hub_access_violation(pr.tenant_id, pr.id), '; ')
  INTO v_bad FROM public.permission_roles pr
  WHERE pr.deleted_at IS NULL AND public.rbp_hub_access_violation(pr.tenant_id, pr.id) IS NOT NULL;
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'D18: roles with an Admin Center key and no admin_center.access: %', v_bad;
  END IF;

  -- The table: RLS forced, no permissive DELETE or ALL policy, the RESTRICTIVE ones in place.
  IF NOT EXISTS (SELECT 1 FROM pg_class WHERE oid = 'public.theme_versions'::regclass AND relrowsecurity AND relforcerowsecurity) THEN
    RAISE EXCEPTION 'D18: theme_versions must have RLS enabled and forced';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'theme_versions'
             AND permissive = 'PERMISSIVE' AND cmd IN ('DELETE', 'ALL')) THEN
    RAISE EXCEPTION 'D18: theme_versions takes no permissive DELETE or ALL policy';
  END IF;
  IF (SELECT count(*) FROM pg_policies WHERE schemaname = 'public' AND permissive = 'RESTRICTIVE'
      AND ((tablename = 'theme_versions' AND policyname IN ('theme_versions_rbp_insert', 'theme_versions_rbp_update'))
           OR (tablename = 'stored_files' AND policyname IN ('stored_files_rbp_insert', 'stored_files_rbp_update')))
      AND coalesce(qual, '') || coalesce(with_check, '') LIKE '%admin.manage_theme%') <> 4 THEN
    RAISE EXCEPTION 'D18: the RESTRICTIVE write policies of theme_versions and stored_files must ask for admin.manage_theme';
  END IF;

  -- Privileges: anon, authenticated and worker_app hold none; service_role reads; prisma_app writes the draft's
  -- columns only, never a status, version or stamp, and deletes nothing.
  FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated', 'worker_app'] LOOP
    IF has_table_privilege(v_role, 'public.theme_versions', 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER') THEN
      RAISE EXCEPTION 'D18: % holds a privilege on theme_versions', v_role;
    END IF;
  END LOOP;
  IF has_table_privilege('service_role', 'public.theme_versions', 'INSERT, UPDATE, DELETE, TRUNCATE')
     OR NOT has_table_privilege('service_role', 'public.theme_versions', 'SELECT') THEN
    RAISE EXCEPTION 'D18: service_role only reads theme_versions';
  END IF;
  IF has_table_privilege('prisma_app', 'public.theme_versions', 'DELETE, TRUNCATE')
     OR has_any_column_privilege('prisma_app', 'public.theme_versions', 'INSERT') IS NOT TRUE
     OR EXISTS (
       SELECT 1 FROM unnest(ARRAY['id', 'version', 'status', 'restored_from_version', 'created_at', 'created_by',
                                  'updated_at', 'updated_by', 'published_at', 'published_by', 'retired_at']) AS c(name)
       WHERE has_column_privilege('prisma_app', 'public.theme_versions', c.name, 'INSERT')
          OR has_column_privilege('prisma_app', 'public.theme_versions', c.name, 'UPDATE')) THEN
    RAISE EXCEPTION 'D18: prisma_app writes only the draft''s columns of theme_versions';
  END IF;

  -- Functions: definer with an empty search_path, owned by a role that bypasses RLS; EXECUTE exactly prisma_app
  -- for the six it calls, nobody for the guard, the session check and the audit helper.
  IF EXISTS (
    SELECT 1 FROM pg_proc p JOIN pg_roles r ON r.oid = p.proowner
    WHERE p.pronamespace = 'public'::regnamespace
      AND p.proname IN ('theme_version_guard', 'theme_session', 'theme_publish', 'theme_restore', 'theme_reset',
                        'tenant_theme', 'login_brand', 'login_brand_file', 'stored_file_guard')
      AND (NOT p.prosecdef OR NOT (p.proconfig @> ARRAY['search_path=""']) OR NOT (r.rolbypassrls OR r.rolsuper))
  ) THEN
    RAISE EXCEPTION 'D18: the theme functions are SECURITY DEFINER, with an empty search_path and an owner that bypasses RLS';
  END IF;
  FOREACH v_fn IN ARRAY ARRAY['public.theme_publish(uuid, timestamptz)', 'public.theme_restore(uuid, uuid)',
                              'public.theme_reset(uuid)', 'public.tenant_theme(uuid)', 'public.login_brand(text)',
                              'public.login_brand_file(text, uuid, text)'] LOOP
    FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role', 'worker_app'] LOOP
      IF has_function_privilege(v_role, v_fn, 'EXECUTE') THEN
        RAISE EXCEPTION 'D18: % may execute %', v_role, v_fn;
      END IF;
    END LOOP;
    IF NOT has_function_privilege('prisma_app', v_fn, 'EXECUTE') THEN
      RAISE EXCEPTION 'D18: prisma_app must execute %', v_fn;
    END IF;
  END LOOP;
  FOREACH v_fn IN ARRAY ARRAY['public.theme_version_guard()', 'public.theme_session()', 'public.stored_file_guard()',
                              'public.theme_audit_change(public.theme_versions, public.theme_versions)'] LOOP
    FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role', 'prisma_app', 'worker_app'] LOOP
      IF has_function_privilege(v_role, v_fn, 'EXECUTE') THEN
        RAISE EXCEPTION 'D18: % may execute %', v_role, v_fn;
      END IF;
    END LOOP;
  END LOOP;
END;
$$;

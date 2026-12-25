-- D18, D40 (Phase 11 PR 7f-3): the variant of the Glass style on the theme
-- versions (the user's decisions of 2026-12-24 to PR 7f, and their answers of
-- 2026-12-25 to PR 7f-3, ROADMAP).
--
-- What changes:
-- - theme_versions.glass_variant: 'panel' («Panel», the default), 'cards'
--   («Tarjetas») or 'intense' («Intenso»), a closed list. Its veil, panes and
--   blur are fixed per variant in the web app (globals.css); the database
--   keeps only which one. Every version keeps one whatever its preset, so a
--   tenant that goes back to Glass finds the last it saved. Under the same
--   policies as the other values of a version (admin.manage_theme with edit,
--   and AAL2).
-- - The guard freezes it with the other values of a published or discarded
--   version; the audit entry and theme_restore carry it.
-- - theme_primary_ok() gains a form with the variant, and the CHECK of the
--   primary color uses it: with Glass and «Intenso» the color also needs 3:1
--   on the darkest color a light pane of that variant can show. Any other
--   preset or variant keeps the rule it had.
-- - tenant_theme() returns it, and only while the published preset is Glass.
-- - login_brand(), login_brand_file(), email_branding() and email_logo() do
--   not change: the login, the emails and the PDFs have no layer and keep
--   Glass's own colors.
--
-- tenant_theme() changes its return type, so it is dropped and created again
-- with its grants; it only gains a column, at the end, and its reader names the
-- columns it selects, so a web process of the release before reads it
-- unchanged (D22). Every other function is replaced in place and keeps its
-- privileges; each REVOKE is repeated here so the file says them (D77).

-- ─── 1. theme_versions.glass_variant ───────────────────────────────────────

-- GLASS_VARIANTS of apps/web/src/lib/theme/glass-variant.ts (theme-glass-variant.test.ts compares them). A constant
-- default: the versions that exist become «Panel», what they show today, without touching their rows or the guard.
ALTER TABLE public.theme_versions
  ADD COLUMN glass_variant text NOT NULL DEFAULT 'panel',
  ADD CONSTRAINT theme_versions_glass_variant_check CHECK (glass_variant IN ('panel', 'cards', 'intense'));

-- Under the policies of the other values: the key (edit) and AAL2 for any write. No other role gains anything:
-- anon, authenticated and worker_app hold no privilege on the table, and service_role only reads it.
GRANT INSERT (glass_variant) ON public.theme_versions TO prisma_app;
GRANT UPDATE (glass_variant) ON public.theme_versions TO prisma_app;

-- ─── 2. The primary color, checked against the variant ─────────────────────

-- theme_primary_ok(preset, color) and, with Glass and «Intenso», 3:1 on #c3c4c5: a light pane of that variant (60 %
-- of the surface over 45 % of the canvas) over a black image, the darkest it can be. What reaches 3:1 there is darker
-- than it, so it reaches more on the pane's other end, #fcfdfe. In dark the app derives the accent, so nothing is
-- checked here.
-- glass-variant.ts computes the same color from the presets (theme-glass-variant.test.ts compares the verdicts).
CREATE FUNCTION public.theme_primary_ok(p_preset text, p_variant text, p_color text)
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
PARALLEL SAFE
SET search_path = ''
AS $$
BEGIN
  RETURN public.theme_primary_ok(p_preset, p_color)
    AND (p_preset IS DISTINCT FROM 'glass' OR p_variant IS DISTINCT FROM 'intense'
         OR coalesce(public.theme_contrast(p_color, '#c3c4c5') >= 3::float8, false));
END;
$$;

REVOKE ALL ON FUNCTION public.theme_primary_ok(text, text, text) FROM PUBLIC, anon, authenticated, service_role, worker_app;
-- The CHECK runs it as the role that writes a draft.
GRANT EXECUTE ON FUNCTION public.theme_primary_ok(text, text, text) TO prisma_app;

-- Every version is «Panel» here, so each keeps the verdict it had.
ALTER TABLE public.theme_versions
  DROP CONSTRAINT theme_versions_primary_contrast,
  ADD CONSTRAINT theme_versions_primary_contrast
    CHECK (status IN ('retired', 'discarded') OR primary_color IS NULL
           OR public.theme_primary_ok(preset_id, glass_variant, primary_color));

-- ─── 3. The guard: 7f-2's, with the variant frozen ─────────────────────────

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
              NEW.favicon_file_id, NEW.glass_background_file_id, NEW.glass_variant, NEW.primary_color, NEW.secondary_color, NEW.font_id,
              NEW.updated_at, NEW.updated_by, NEW.published_at, NEW.published_by, NEW.discarded_at, NEW.discarded_by)
             IS NOT DISTINCT FROM
             (OLD.preset_id, OLD.login_brand, OLD.logo_light_file_id, OLD.logo_dark_file_id, OLD.login_background_file_id,
              OLD.favicon_file_id, OLD.glass_background_file_id, OLD.glass_variant, OLD.primary_color, OLD.secondary_color, OLD.font_id,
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
          NEW.favicon_file_id, NEW.glass_background_file_id, NEW.glass_variant, NEW.primary_color, NEW.secondary_color, NEW.font_id,
          NEW.updated_at, NEW.updated_by, NEW.published_at, NEW.published_by, NEW.retired_at)
         IS NOT DISTINCT FROM
         (OLD.preset_id, OLD.login_brand, OLD.logo_light_file_id, OLD.logo_dark_file_id, OLD.login_background_file_id,
          OLD.favicon_file_id, OLD.glass_background_file_id, OLD.glass_variant, OLD.primary_color, OLD.secondary_color, OLD.font_id,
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

-- ─── 4. The audit entry and restore carry the variant ──────────────────────

-- As 7f-2's, with the variant ([before, after]; no version counts as «Panel», as it counts as Clean).
-- apps/web/src/lib/theme/theme-write.ts builds the same object for a saved draft.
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
    'glass_variant', jsonb_build_array(coalesce((p_old).glass_variant, 'panel'), coalesce((p_new).glass_variant, 'panel')),
    'primary', jsonb_build_array((p_old).primary_color, (p_new).primary_color),
    'secondary', jsonb_build_array((p_old).secondary_color, (p_new).secondary_color),
    'font', jsonb_build_array((p_old).font_id, (p_new).font_id));
$$;

REVOKE ALL ON FUNCTION public.theme_audit_change(public.theme_versions, public.theme_versions)
  FROM PUBLIC, anon, authenticated, service_role, prisma_app, worker_app;

-- As 7f-2's; the copy takes the variant too.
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
                                          glass_background_file_id, glass_variant, primary_color, secondary_color,
                                          font_id, restored_from_version)
  VALUES (v_tenant, 'published', v_source.preset_id, v_source.login_brand, v_source.logo_light_file_id,
          v_source.logo_dark_file_id, v_source.login_background_file_id, v_source.favicon_file_id,
          v_source.glass_background_file_id, v_source.glass_variant, v_source.primary_color, v_source.secondary_color,
          v_source.font_id, v_source.version)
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

-- ─── 5. What every page of a session reads ─────────────────────────────────

-- 7f-2's, with the variant at the end, and only when the published preset is Glass (NULL with any other).
DROP FUNCTION public.tenant_theme(uuid);
CREATE FUNCTION public.tenant_theme(p_tenant_id uuid)
RETURNS TABLE (preset_id text, primary_color text, secondary_color text, font_id text, tenant_name text,
               logo_light_file_id uuid, logo_light_sha256 text, logo_light_width integer, logo_light_height integer,
               logo_dark_file_id uuid, logo_dark_sha256 text, logo_dark_width integer, logo_dark_height integer,
               favicon_file_id uuid, favicon_sha256 text,
               glass_background_file_id uuid, glass_background_sha256 text, glass_variant text)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT v.preset_id, v.primary_color, v.secondary_color, v.font_id, t.name,
         ll.id, ll.sha256, ll.width, ll.height, ld.id, ld.sha256, ld.width, ld.height, fv.id, fv.sha256,
         gb.id, gb.sha256, CASE WHEN v.preset_id = 'glass' THEN v.glass_variant END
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

-- ─── 6. The proof ───────────────────────────────────────────────────────────

DO $$
DECLARE
  v_role text;
  v_fn   text;
  v_def  text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_class WHERE oid = 'public.theme_versions'::regclass AND relrowsecurity AND relforcerowsecurity) THEN
    RAISE EXCEPTION 'D18: theme_versions must have RLS enabled and forced';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'theme_versions'
             AND permissive = 'PERMISSIVE' AND cmd IN ('DELETE', 'ALL')) THEN
    RAISE EXCEPTION 'D18: theme_versions takes no permissive DELETE or ALL policy';
  END IF;
  FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated', 'worker_app'] LOOP
    IF has_table_privilege(v_role, 'public.theme_versions', 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
       OR has_any_column_privilege(v_role, 'public.theme_versions', 'SELECT, INSERT, UPDATE, REFERENCES') THEN
      RAISE EXCEPTION 'D18: % holds a privilege on theme_versions', v_role;
    END IF;
  END LOOP;
  -- service_role reads every tenant's rows and writes nothing, the new column included.
  IF has_table_privilege('service_role', 'public.theme_versions', 'INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
     OR has_any_column_privilege('service_role', 'public.theme_versions', 'INSERT, UPDATE, REFERENCES') THEN
    RAISE EXCEPTION 'D18: service_role holds a write privilege on theme_versions';
  END IF;

  -- prisma_app writes a draft's variant, never its status; no one else writes the column.
  IF NOT has_column_privilege('prisma_app', 'public.theme_versions', 'glass_variant', 'INSERT')
     OR NOT has_column_privilege('prisma_app', 'public.theme_versions', 'glass_variant', 'UPDATE') THEN
    RAISE EXCEPTION 'D18: prisma_app must write theme_versions.glass_variant';
  END IF;
  IF has_column_privilege('prisma_app', 'public.theme_versions', 'status', 'INSERT')
     OR has_column_privilege('prisma_app', 'public.theme_versions', 'status', 'UPDATE') THEN
    RAISE EXCEPTION 'D18: prisma_app writes theme_versions.status';
  END IF;

  -- The column takes the three of the list, is never NULL and starts as «Panel»; every version that exists is one.
  IF NOT EXISTS (
    SELECT 1 FROM pg_attribute a JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
    WHERE a.attrelid = 'public.theme_versions'::regclass AND a.attname = 'glass_variant' AND a.attnotnull
      AND pg_get_expr(d.adbin, d.adrelid) = '''panel''::text'
  ) THEN
    RAISE EXCEPTION 'D18: theme_versions.glass_variant must be NOT NULL with «Panel» by default';
  END IF;
  IF EXISTS (SELECT 1 FROM public.theme_versions t WHERE t.glass_variant <> 'panel') THEN
    RAISE EXCEPTION 'D18: every version that exists must be «Panel»';
  END IF;
  SELECT pg_get_constraintdef(c.oid) INTO v_def FROM pg_constraint c
  WHERE c.conrelid = 'public.theme_versions'::regclass AND c.conname = 'theme_versions_primary_contrast' AND c.convalidated;
  IF v_def IS NULL OR position('theme_primary_ok(preset_id, glass_variant, primary_color)' IN v_def) = 0 THEN
    RAISE EXCEPTION 'D18: the CHECK of the primary color must take the variant';
  END IF;

  -- The rule: «Intenso» refuses a red that «Panel», «Tarjetas» and another preset take; Glass's own accent passes in the three.
  IF public.theme_primary_ok('glass', 'intense', '#dc2626')
     OR NOT public.theme_primary_ok('glass', 'panel', '#dc2626')
     OR NOT public.theme_primary_ok('glass', 'cards', '#dc2626')
     OR NOT public.theme_primary_ok('clean', 'intense', '#dc2626')
     OR NOT public.theme_primary_ok('glass', 'intense', '#0b6bcb')
     OR public.theme_primary_ok('glass', 'intense', NULL) IS DISTINCT FROM false
     OR public.theme_primary_ok('glass', 'panel', '#ffffff') THEN
    RAISE EXCEPTION 'D18: theme_primary_ok must ask more of the primary color with Glass and «Intenso», and only there';
  END IF;

  -- Every function that lists a version's values names the new column.
  FOREACH v_fn IN ARRAY ARRAY['theme_version_guard', 'theme_audit_change', 'theme_restore', 'tenant_theme'] LOOP
    SELECT p.prosrc INTO v_def FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = v_fn;
    IF v_def IS NULL OR position('glass_variant' IN v_def) = 0 OR position('glass_background' IN v_def) = 0 THEN
      RAISE EXCEPTION 'D18: % must name the Glass variant and its background', v_fn;
    END IF;
  END LOOP;
  -- Both transitions that freeze a version compare it (NEW and OLD, twice each).
  SELECT p.prosrc INTO v_def FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = 'theme_version_guard';
  IF (length(v_def) - length(replace(v_def, 'NEW.glass_variant', ''))) / length('NEW.glass_variant') <> 2
     OR (length(v_def) - length(replace(v_def, 'OLD.glass_variant', ''))) / length('OLD.glass_variant') <> 2 THEN
    RAISE EXCEPTION 'D18: theme_version_guard must freeze the variant of a published and of a discarded version';
  END IF;
  -- Only while the published preset is Glass.
  SELECT p.prosrc INTO v_def FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = 'tenant_theme';
  IF position('CASE WHEN v.preset_id = ''glass'' THEN v.glass_variant END' IN v_def) = 0 THEN
    RAISE EXCEPTION 'D18: tenant_theme must give the variant only while the published preset is Glass';
  END IF;
  -- The login, the emails and the PDFs never learn it.
  FOREACH v_fn IN ARRAY ARRAY['login_brand', 'login_brand_file', 'email_branding', 'email_logo'] LOOP
    SELECT p.prosrc INTO v_def FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = v_fn;
    IF v_def IS NULL OR position('glass_variant' IN v_def) > 0 THEN
      RAISE EXCEPTION 'D18: % must not name the Glass variant', v_fn;
    END IF;
  END LOOP;

  IF EXISTS (
    SELECT 1 FROM pg_proc p JOIN pg_roles r ON r.oid = p.proowner
    WHERE p.pronamespace = 'public'::regnamespace
      AND p.proname IN ('theme_version_guard', 'theme_restore', 'tenant_theme')
      -- coalesce: a function without any setting has a NULL proconfig, which would pass unseen.
      AND (NOT p.prosecdef OR NOT coalesce(p.proconfig @> ARRAY['search_path=""'], false) OR NOT (r.rolbypassrls OR r.rolsuper))
  ) THEN
    RAISE EXCEPTION 'D18: the theme functions are SECURITY DEFINER, with an empty search_path and an owner that bypasses RLS';
  END IF;
  -- The two forms of theme_primary_ok() and the audit's object are pure: they read no table and need no definer.
  IF EXISTS (
    SELECT 1 FROM pg_proc p
    WHERE p.pronamespace = 'public'::regnamespace AND p.proname IN ('theme_primary_ok', 'theme_audit_change')
      AND (p.prosecdef OR p.provolatile <> 'i' OR NOT coalesce(p.proconfig @> ARRAY['search_path=""'], false))
  ) THEN
    RAISE EXCEPTION 'D18: theme_primary_ok and theme_audit_change are IMMUTABLE, with an empty search_path';
  END IF;
  -- D77: postgres owns them, as every function of public.
  IF EXISTS (
    SELECT 1 FROM pg_proc p JOIN pg_roles r ON r.oid = p.proowner
    WHERE p.pronamespace = 'public'::regnamespace
      AND p.proname IN ('theme_version_guard', 'theme_audit_change', 'theme_restore', 'tenant_theme', 'theme_primary_ok')
      AND r.rolname <> 'postgres'
  ) THEN
    RAISE EXCEPTION 'D77: postgres must own the theme functions';
  END IF;
  FOREACH v_fn IN ARRAY ARRAY['public.tenant_theme(uuid)', 'public.theme_restore(uuid, uuid)',
                              'public.theme_primary_ok(text, text, text)'] LOOP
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
    IF has_function_privilege(v_role, 'public.theme_version_guard()', 'EXECUTE')
       OR has_function_privilege(v_role, 'public.theme_audit_change(public.theme_versions, public.theme_versions)', 'EXECUTE') THEN
      RAISE EXCEPTION 'D18: % may execute the theme guard or the audit change', v_role;
    END IF;
  END LOOP;
END;
$$;

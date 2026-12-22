-- D18 (Phase 11 PR 7e-2b): the company's brand in its emails (the user's
-- answers of 2026-12-21 to the questions of PR 7e and PR 7e-2, ROADMAP, and
-- their precisions of 2026-12-22).
--
-- What changes:
-- - stored_files: a new purpose, email_logo, the small copy of a logo for light
--   backgrounds that the emails attach inline (CID): a PNG of at most 480 x 80
--   px and 100 KiB (102,400 bytes), made by the web when that logo is uploaded.
--   source_file_id names the logo it was made from: a copy always has one, any
--   other file never. One copy per source, ever (a source never changes and
--   never comes back once deleted). prisma_app inserts the column and never
--   updates it.
-- - stored_file_guard(): source_file_id joins the frozen columns; a copy is
--   inserted only for a live logo of the tenant, and it is never deleted while
--   its source is live.
-- - stored_file_copy_follows(): when a logo is soft-deleted, its copy is too, in
--   the same statement and by the same person. The rule lives in the database,
--   so a web of the release before (which deletes only the logo) keeps it.
-- - theme_preset_accent(): each preset's accent in light mode, the color of the
--   emails when the published version has no primary color (answer 6 of 7e-2).
--   theme-email-brand.test.ts compares it with the TypeScript presets.
-- - email_branding() keeps its signature and its columns (D22): logo_url is
--   always NULL, and primary_color is the published version's primary color, or
--   its preset's accent, or NULL without a published version (packages/email
--   then uses Scalia's). The login opt-in plays no part (answer 5 of 7e-2). It
--   no longer reads company.branding, even if such a row comes back.
-- - email_logo(): the published version's light logo and its copy, for the
--   worker alone. No row without a published light logo (a dark logo alone, or
--   none); a row with null columns for a light logo without a copy (the logos
--   uploaded in 7e-1 are not backfilled: the email shows the name in text and the
--   worker logs a code until the logo is uploaded again).
-- - company.branding is retired: its rows are removed, without copying their
--   values (answer 15 of 7e), and system_configurations_select no longer names
--   it.
--
-- D22: every change is an expand step but the retirement of company.branding,
-- which nothing of the running or the previous image reads but email_branding()
-- (replaced here). The CHECKs added to stored_files reject no value a write path
-- of the previous image produces: that web never writes source_file_id nor the
-- purpose email_logo. The order of a deploy is this migration, then the worker,
-- then the web: a worker of the release before refuses the keys of purpose
-- email_logo (its key format lists the purposes), so once a copy exists that
-- worker must not run again (its backups and purges would fail on the copy).
-- The web of the release before may run with this schema: it makes no copy, and
-- a logo it uploads gets the name in text in the emails.

-- ─── 1. stored_files: the purpose email_logo and source_file_id ────────────

ALTER TABLE public.stored_files DROP CONSTRAINT stored_files_purpose_check;
ALTER TABLE public.stored_files ADD CONSTRAINT stored_files_purpose_check
  CHECK (purpose IN ('logo', 'favicon', 'login_background', 'glass_background', 'banner', 'email_logo'));

ALTER TABLE public.stored_files DROP CONSTRAINT stored_files_limits_check;
ALTER TABLE public.stored_files ADD CONSTRAINT stored_files_limits_check CHECK (
  byte_size >= 1 AND width >= 1 AND height >= 1
  AND CASE purpose
    WHEN 'logo' THEN byte_size <= 1048576 AND width <= 2000 AND height <= 2000
    WHEN 'favicon' THEN content_type = 'image/png' AND byte_size <= 262144
                        AND width = height AND width BETWEEN 32 AND 512
    WHEN 'banner' THEN byte_size <= 2097152 AND width <= 3000 AND height <= 1000
    WHEN 'email_logo' THEN content_type = 'image/png' AND byte_size <= 102400 AND width <= 480 AND height <= 80
    ELSE byte_size <= 4194304 AND width <= 3840 AND height <= 2160
  END
);

-- NO ACTION: a file is never hard deleted, and deleting a tenant (stored_files_tenant_id_fkey, ON DELETE CASCADE)
-- removes a copy and its source in one statement.
-- The UNIQUE is also the index the foreign key needs (D25).
ALTER TABLE public.stored_files
  ADD COLUMN source_file_id uuid,
  ADD CONSTRAINT stored_files_source_fkey
    FOREIGN KEY (tenant_id, source_file_id) REFERENCES public.stored_files(tenant_id, id),
  ADD CONSTRAINT stored_files_source_check CHECK ((purpose = 'email_logo') = (source_file_id IS NOT NULL)),
  ADD CONSTRAINT stored_files_source_key UNIQUE (tenant_id, source_file_id);

-- Under the policies of the other columns (the key admin.manage_theme with edit, and AAL2). No UPDATE.
GRANT INSERT (source_file_id) ON public.stored_files TO prisma_app;

-- ─── 2. The guard: 7e-2a's, with the copy and its source ───────────────────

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
        AND OLD.id IN (v.logo_light_file_id, v.logo_dark_file_id, v.login_background_file_id, v.favicon_file_id)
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

-- ─── 3. A logo's copy is soft-deleted with it ──────────────────────────────

-- After the logo's row is updated, so the guard of the copy sees its source deleted; the guard stamps deleted_at
-- and deleted_by (the session's person) as for any other delete. Both rows then have the same deleted_at, so the
-- worker's purge removes both objects, and stamps purged_at on both, after the same 30 days (D75).
CREATE FUNCTION public.stored_file_copy_follows()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  UPDATE public.stored_files SET deleted_at = now()
  WHERE tenant_id = NEW.tenant_id AND source_file_id = NEW.id AND deleted_at IS NULL;
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.stored_file_copy_follows() FROM PUBLIC, anon, authenticated, service_role, prisma_app, worker_app;

CREATE TRIGGER stored_files_copy_follows AFTER UPDATE OF deleted_at ON public.stored_files
  FOR EACH ROW WHEN (OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL AND NEW.purpose = 'logo')
  EXECUTE FUNCTION public.stored_file_copy_follows();

-- ─── 4. Each preset's accent in light mode ─────────────────────────────────

-- The values of apps/web/src/lib/theme/presets/<id>.ts (light.colors.accent); theme-email-brand.test.ts fails CI
-- when they differ. Called only by email_branding(), as its owner.
CREATE FUNCTION public.theme_preset_accent(p_preset_id text)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT CASE p_preset_id
    WHEN 'clean' THEN '#4f46e5'
    WHEN 'glass' THEN '#0b6bcb'
    WHEN 'soft' THEN '#b83b6a'
    WHEN 'midnight' THEN '#6b3fd4'
    WHEN 'editorial' THEN '#9b1c31'
    WHEN 'bento' THEN '#0f7a5c'
  END;
$$;

REVOKE ALL ON FUNCTION public.theme_preset_accent(text) FROM PUBLIC, anon, authenticated, service_role, prisma_app, worker_app;

-- ─── 5. What an email shows of its tenant ──────────────────────────────────

-- D20's function, with the same signature and columns (D22): a worker of the release before reads it unchanged and
-- shows the name in text, since logo_url is always NULL. No row when the tenant does not exist or is suspended (D21).
CREATE OR REPLACE FUNCTION public.email_branding(p_tenant_id uuid)
RETURNS TABLE (tenant_name text, logo_url text, primary_color text, locale text)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT t.name,
         NULL::text,
         coalesce(v.primary_color, public.theme_preset_accent(v.preset_id)),
         l.value_json #>> '{}'
  FROM public.tenants t
  LEFT JOIN public.theme_versions v ON v.tenant_id = t.id AND v.status = 'published'
  LEFT JOIN public.system_configurations l ON l.tenant_id = t.id AND l.key = 'platform.locale'
  WHERE t.id = p_tenant_id
    AND t.suspended_at IS NULL;
$$;

REVOKE ALL ON FUNCTION public.email_branding(uuid) FROM PUBLIC, anon, authenticated, service_role, prisma_app;
GRANT EXECUTE ON FUNCTION public.email_branding(uuid) TO worker_app;

-- The published version's logo for light backgrounds and its copy, for the worker to read the copy's bytes (it has
-- no table access) and check them against the row. The key is the row's generated column.
CREATE FUNCTION public.email_logo(p_tenant_id uuid)
RETURNS TABLE (key text, content_type text, byte_size integer, width integer, height integer, sha256 text)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT c.key, c.content_type, c.byte_size, c.width, c.height, c.sha256
  FROM public.tenants t
  JOIN public.theme_versions v ON v.tenant_id = t.id AND v.status = 'published'
  JOIN public.stored_files l ON l.tenant_id = t.id AND l.id = v.logo_light_file_id AND l.deleted_at IS NULL
  LEFT JOIN public.stored_files c ON c.tenant_id = t.id AND c.source_file_id = l.id
       AND c.purpose = 'email_logo' AND c.deleted_at IS NULL
  WHERE t.id = p_tenant_id
    AND t.suspended_at IS NULL;
$$;

REVOKE ALL ON FUNCTION public.email_logo(uuid) FROM PUBLIC, anon, authenticated, service_role, prisma_app;
GRANT EXECUTE ON FUNCTION public.email_logo(uuid) TO worker_app;

-- ─── 6. company.branding is retired ────────────────────────────────────────

DELETE FROM public.system_configurations WHERE key = 'company.branding';

ALTER POLICY system_configurations_select ON public.system_configurations
  USING (
    tenant_id = (SELECT public.requesting_tenant_id())
    AND key IN ('platform.timezone', 'platform.locale')
    AND ((SELECT public.rbp_has_permission('admin.manage_company_settings', 'view'))
         OR (SELECT public.rbp_has_permission('admin.manage_company_settings', 'edit')))
  );

-- ─── 7. The proof ───────────────────────────────────────────────────────────

DO $$
DECLARE
  v_role text;
  v_fn   text;
  v_def  text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_class WHERE oid = 'public.stored_files'::regclass AND relrowsecurity AND relforcerowsecurity) THEN
    RAISE EXCEPTION 'D18: stored_files must have RLS enabled and forced';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'stored_files'
             AND permissive = 'PERMISSIVE' AND cmd IN ('DELETE', 'ALL')) THEN
    RAISE EXCEPTION 'D18: stored_files takes no permissive DELETE or ALL policy';
  END IF;
  FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated', 'worker_app'] LOOP
    IF has_table_privilege(v_role, 'public.stored_files', 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER') THEN
      RAISE EXCEPTION 'D18: % holds a privilege on stored_files', v_role;
    END IF;
  END LOOP;

  -- prisma_app names a copy's source when it inserts the copy, and never changes it.
  IF NOT has_column_privilege('prisma_app', 'public.stored_files', 'source_file_id', 'INSERT') THEN
    RAISE EXCEPTION 'D18: prisma_app must insert stored_files.source_file_id';
  END IF;
  IF has_column_privilege('prisma_app', 'public.stored_files', 'source_file_id', 'UPDATE')
     OR has_column_privilege('service_role', 'public.stored_files', 'source_file_id', 'INSERT')
     OR has_column_privilege('service_role', 'public.stored_files', 'source_file_id', 'UPDATE') THEN
    RAISE EXCEPTION 'D18: only prisma_app inserts stored_files.source_file_id, and nobody updates it';
  END IF;

  -- A copy is a PNG of at most 480 x 80 px and 102,400 bytes, with its source; no other file has a source.
  SELECT pg_get_constraintdef(c.oid) INTO v_def FROM pg_constraint c
  WHERE c.conrelid = 'public.stored_files'::regclass AND c.conname = 'stored_files_limits_check';
  IF v_def IS NULL OR position(
       'WHEN ''email_logo''::text THEN ((content_type = ''image/png''::text) AND (byte_size <= 102400) '
       'AND (width <= 480) AND (height <= 80))' IN v_def) = 0 THEN
    RAISE EXCEPTION 'D18: stored_files_limits_check must hold an email_logo to a PNG of 480 x 80 px and 102400 bytes';
  END IF;
  SELECT pg_get_constraintdef(c.oid) INTO v_def FROM pg_constraint c
  WHERE c.conrelid = 'public.stored_files'::regclass AND c.conname = 'stored_files_purpose_check';
  IF v_def IS NULL OR position('email_logo' IN v_def) = 0 THEN
    RAISE EXCEPTION 'D18: stored_files_purpose_check must allow email_logo';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.stored_files'::regclass
                 AND conname = 'stored_files_source_check' AND contype = 'c')
     OR NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.stored_files'::regclass
                    AND conname = 'stored_files_source_key' AND contype = 'u')
     OR NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.stored_files'::regclass
                    AND conname = 'stored_files_source_fkey' AND contype = 'f') THEN
    RAISE EXCEPTION 'D18: a copy and its source must be tied by stored_files_source_check, _key and _fkey';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.stored_files'::regclass
                 AND tgname = 'stored_files_copy_follows' AND tgenabled = 'O') THEN
    RAISE EXCEPTION 'D18: stored_files_copy_follows must soft-delete a copy with its source';
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_proc p JOIN pg_roles r ON r.oid = p.proowner
    WHERE p.pronamespace = 'public'::regnamespace
      AND p.proname IN ('stored_file_guard', 'stored_file_copy_follows', 'email_branding', 'email_logo')
      -- coalesce: a function without any setting has a NULL proconfig, which would pass unseen.
      AND (NOT p.prosecdef OR NOT coalesce(p.proconfig @> ARRAY['search_path=""'], false) OR NOT (r.rolbypassrls OR r.rolsuper))
  ) THEN
    RAISE EXCEPTION 'D18: the email brand functions are SECURITY DEFINER, with an empty search_path and an owner that bypasses RLS';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid = 'public.theme_preset_accent(text)'::regprocedure
                 AND NOT prosecdef AND provolatile = 'i' AND proconfig @> ARRAY['search_path=""']) THEN
    RAISE EXCEPTION 'D18: theme_preset_accent is IMMUTABLE and invoker, with an empty search_path';
  END IF;

  -- The worker alone reads what an email shows; no application role runs the guards or theme_preset_accent().
  FOREACH v_fn IN ARRAY ARRAY['public.email_branding(uuid)', 'public.email_logo(uuid)'] LOOP
    FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role', 'prisma_app'] LOOP
      IF has_function_privilege(v_role, v_fn, 'EXECUTE') THEN
        RAISE EXCEPTION 'D18: % may execute %', v_role, v_fn;
      END IF;
    END LOOP;
    IF NOT has_function_privilege('worker_app', v_fn, 'EXECUTE') THEN
      RAISE EXCEPTION 'D18: worker_app must execute %', v_fn;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_proc p, aclexplode(p.proacl) a WHERE p.oid = v_fn::regprocedure AND a.grantee = 0) THEN
      RAISE EXCEPTION 'D18: PUBLIC may execute %', v_fn;
    END IF;
  END LOOP;
  FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role', 'prisma_app', 'worker_app'] LOOP
    IF has_function_privilege(v_role, 'public.stored_file_guard()', 'EXECUTE')
       OR has_function_privilege(v_role, 'public.stored_file_copy_follows()', 'EXECUTE')
       OR has_function_privilege(v_role, 'public.theme_preset_accent(text)', 'EXECUTE') THEN
      RAISE EXCEPTION 'D18: % may execute a stored file guard or the preset accents', v_role;
    END IF;
  END LOOP;

  -- D22: email_branding keeps what it returns.
  IF pg_get_function_result('public.email_branding(uuid)'::regprocedure)
     <> 'TABLE(tenant_name text, logo_url text, primary_color text, locale text)' THEN
    RAISE EXCEPTION 'D18: email_branding must keep its columns (D22)';
  END IF;

  -- company.branding is gone: no row, no policy that names it, and email_branding does not read it.
  IF EXISTS (SELECT 1 FROM public.system_configurations WHERE key = 'company.branding') THEN
    RAISE EXCEPTION 'D18: company.branding rows are left';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'system_configurations'
             AND (coalesce(qual, '') LIKE '%company.branding%' OR coalesce(with_check, '') LIKE '%company.branding%')) THEN
    RAISE EXCEPTION 'D18: a policy of system_configurations still names company.branding';
  END IF;
  SELECT p.qual INTO v_def FROM pg_policies p
  WHERE p.schemaname = 'public' AND p.tablename = 'system_configurations'
    AND p.policyname = 'system_configurations_select' AND p.cmd = 'SELECT';
  IF v_def IS NULL
     OR v_def NOT LIKE '%tenant_id = ( SELECT requesting_tenant_id()%'
     OR v_def NOT LIKE '%''platform.timezone''::text, ''platform.locale''::text]%'
     OR v_def NOT LIKE '%rbp_has_permission(''admin.manage_company_settings''::text, ''view''::rbp_action)%'
     OR v_def NOT LIKE '%rbp_has_permission(''admin.manage_company_settings''::text, ''edit''::rbp_action)%' THEN
    RAISE EXCEPTION 'D18: system_configurations_select must ask admin.manage_company_settings for the two platform rows of the session''s tenant: %',
      coalesce(v_def, 'no policy');
  END IF;
  IF (SELECT prosrc FROM pg_proc WHERE oid = 'public.email_branding(uuid)'::regprocedure) LIKE '%company.branding%' THEN
    RAISE EXCEPTION 'D18: email_branding still reads company.branding';
  END IF;
END;
$$;

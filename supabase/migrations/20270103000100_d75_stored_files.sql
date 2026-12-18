-- D75 (Phase 11, PR 7a): the tenants' files, stored on Supabase Storage.
--
-- 1. One private bucket, `tenant-files`, for every tenant. Its objects are named
--    by the server: `<tenant id>/<purpose>/<file id>.<png|webp>`. storage.objects
--    keeps its RLS and gets no policy, so anon and authenticated can neither list,
--    read, upload nor sign anything; only the server's storage keys reach it.
-- 2. public.stored_files: one row per stored object, with its size, dimensions
--    and SHA-256. The key is a generated column, so a row can only name its own
--    tenant's prefix. Soft delete only; the worker purges the bytes later and
--    stamps purged_at.
-- 3. prisma_app reads its tenant's rows and inserts or soft-deletes them at AAL2.
--    PR 7c narrows the writes to «Administrar tema» (admin.manage_theme, edit).
-- 4. worker_app reaches the table only through two SECURITY DEFINER functions,
--    for the storage.sweep job (orphans after 24 h, purge 30 days after a soft
--    delete).
-- 5. The storage.sweep queue.
--
-- Deploy order: this migration before the web and the worker of PR 7a.

-- ─── 1. Bucket ─────────────────────────────────────────────────────────────

-- scripts/db-reset-sync.sh replays every migration on a database where they
-- already ran, after dropping public and the schemas the migrations create, but
-- not storage: there the bucket already exists. The update sets its privacy,
-- size limit and types again, whatever they were; section 7 checks all three.
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES ('tenant-files', 'tenant-files', false, 4194304, ARRAY['image/png', 'image/webp'])
ON CONFLICT (id) DO UPDATE SET
  name               = EXCLUDED.name,
  public             = EXCLUDED.public,
  file_size_limit    = EXCLUDED.file_size_limit,
  allowed_mime_types = EXCLUDED.allowed_mime_types;

-- ─── 2. Table ──────────────────────────────────────────────────────────────

CREATE TABLE public.stored_files (
  id           uuid        NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  tenant_id    uuid        NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  purpose      text        NOT NULL,
  content_type text        NOT NULL,
  key          text        NOT NULL GENERATED ALWAYS AS (
    tenant_id::text || '/' || purpose || '/' || id::text
    || CASE content_type WHEN 'image/webp' THEN '.webp' ELSE '.png' END
  ) STORED,
  byte_size    integer     NOT NULL,
  width        integer     NOT NULL,
  height       integer     NOT NULL,
  sha256       text        NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  created_by   uuid        NOT NULL,
  deleted_at   timestamptz,
  deleted_by   uuid,
  purged_at    timestamptz,
  CONSTRAINT stored_files_purpose_check
    CHECK (purpose IN ('logo', 'favicon', 'login_background', 'glass_background', 'banner')),
  CONSTRAINT stored_files_content_type_check CHECK (content_type IN ('image/png', 'image/webp')),
  CONSTRAINT stored_files_sha256_check CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  -- The limits of each purpose (D75, the user's answer of 2026-12-17), checked again here.
  CONSTRAINT stored_files_limits_check CHECK (
    byte_size >= 1 AND width >= 1 AND height >= 1
    AND CASE purpose
      WHEN 'logo' THEN byte_size <= 1048576 AND width <= 2000 AND height <= 2000
      WHEN 'favicon' THEN byte_size <= 262144 AND width = height AND width <= 512
      WHEN 'banner' THEN byte_size <= 2097152 AND width <= 3000 AND height <= 1000
      ELSE byte_size <= 4194304 AND width <= 3840 AND height <= 2160
    END
  ),
  CONSTRAINT stored_files_deleted_stamp CHECK ((deleted_at IS NULL) = (deleted_by IS NULL)),
  CONSTRAINT stored_files_purged_after_delete CHECK (purged_at IS NULL OR deleted_at IS NOT NULL),
  CONSTRAINT stored_files_key_key UNIQUE (key),
  CONSTRAINT stored_files_tenant_id_key UNIQUE (tenant_id, id),
  CONSTRAINT stored_files_created_by_fkey FOREIGN KEY (tenant_id, created_by) REFERENCES public.users(tenant_id, id),
  CONSTRAINT stored_files_deleted_by_fkey FOREIGN KEY (tenant_id, deleted_by) REFERENCES public.users(tenant_id, id)
);

CREATE INDEX idx_stored_files_created_by ON public.stored_files (tenant_id, created_by);
CREATE INDEX idx_stored_files_deleted_by ON public.stored_files (tenant_id, deleted_by);
-- The sweep's purge candidates.
CREATE INDEX idx_stored_files_purge ON public.stored_files (deleted_at, id) WHERE deleted_at IS NOT NULL AND purged_at IS NULL;

COMMENT ON TABLE public.stored_files IS
  'D75 (PR 7a): one row per object of the tenant-files bucket (key <tenant>/<purpose>/<id>.<ext>), with size, dimensions and SHA-256; soft delete, purged by the worker''s storage.sweep.';

-- ─── 3. Guard ──────────────────────────────────────────────────────────────
-- On insert: the author is the session's user and nothing starts deleted. On
-- update: what describes the object never changes; deleted_at goes from null to
-- now() once (stamping deleted_by), and purged_at only after it.

CREATE FUNCTION public.stored_file_guard()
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

CREATE TRIGGER stored_files_guard BEFORE INSERT OR UPDATE ON public.stored_files
  FOR EACH ROW EXECUTE FUNCTION public.stored_file_guard();

REVOKE ALL ON FUNCTION public.stored_file_guard() FROM PUBLIC, anon, authenticated, service_role, prisma_app;

-- ─── 4. RLS and privileges ─────────────────────────────────────────────────

ALTER TABLE public.stored_files ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.stored_files FORCE ROW LEVEL SECURITY;

REVOKE ALL ON public.stored_files FROM PUBLIC, anon, authenticated, service_role, prisma_app, worker_app;
-- service_role's SELECT, as on every tenant table; nothing else.
GRANT SELECT ON public.stored_files TO service_role;
GRANT SELECT ON public.stored_files TO prisma_app;
GRANT INSERT (id, tenant_id, purpose, content_type, byte_size, width, height, sha256) ON public.stored_files TO prisma_app;
GRANT UPDATE (deleted_at) ON public.stored_files TO prisma_app;

CREATE POLICY stored_files_select ON public.stored_files FOR SELECT TO prisma_app
  USING (tenant_id = (SELECT public.requesting_tenant_id()));
CREATE POLICY stored_files_insert ON public.stored_files FOR INSERT TO prisma_app
  WITH CHECK (
    tenant_id = (SELECT public.requesting_tenant_id())
    AND (SELECT public.requesting_aal2())
  );
CREATE POLICY stored_files_soft_delete ON public.stored_files FOR UPDATE TO prisma_app
  USING (
    tenant_id = (SELECT public.requesting_tenant_id())
    AND deleted_at IS NULL
    AND (SELECT public.requesting_aal2())
  )
  WITH CHECK (
    tenant_id = (SELECT public.requesting_tenant_id())
    AND (SELECT public.requesting_aal2())
  );
CREATE POLICY no_hard_delete_authenticated ON public.stored_files
  AS RESTRICTIVE FOR DELETE TO authenticated, prisma_app, service_role USING (false);

-- ─── 5. The worker's functions (storage.sweep) ─────────────────────────────

-- Of a page of the bucket's keys (at most 1000, as S3 lists them), the ones no live row names: a key whose row
-- was purged counts as unknown, so bytes left behind by a purge interrupted after its stamp are collected later.
CREATE FUNCTION public.storage_unknown_keys(p_keys text[])
RETURNS SETOF text
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF p_keys IS NULL OR cardinality(p_keys) > 1000 THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'storage.too_many_keys';
  END IF;
  RETURN QUERY
    SELECT DISTINCT k.key
    FROM unnest(p_keys) AS k(key)
    WHERE NOT EXISTS (SELECT 1 FROM public.stored_files f WHERE f.key = k.key AND f.purged_at IS NULL);
END;
$$;

-- Stamps purged_at on up to p_limit rows soft-deleted more than 30 days ago, oldest first, and returns their keys:
-- the worker deletes the bytes after the stamp, so a live row (purged_at null) always has its bytes.
CREATE FUNCTION public.storage_purge(p_limit integer)
RETURNS TABLE (id uuid, key text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  RETURN QUERY
    WITH due AS (
      SELECT f.id
      FROM public.stored_files f
      WHERE f.deleted_at < now() - interval '30 days'
        AND f.purged_at IS NULL
      ORDER BY f.deleted_at, f.id
      LIMIT least(greatest(coalesce(p_limit, 1), 1), 1000)
      FOR UPDATE SKIP LOCKED
    )
    UPDATE public.stored_files f
    SET purged_at = now()
    FROM due
    WHERE f.id = due.id
    RETURNING f.id, f.key;
END;
$$;

REVOKE ALL ON FUNCTION public.storage_unknown_keys(text[]) FROM PUBLIC, anon, authenticated, service_role, prisma_app;
REVOKE ALL ON FUNCTION public.storage_purge(integer) FROM PUBLIC, anon, authenticated, service_role, prisma_app;
GRANT EXECUTE ON FUNCTION public.storage_unknown_keys(text[]) TO worker_app;
GRANT EXECUTE ON FUNCTION public.storage_purge(integer) TO worker_app;

-- ─── 6. Queue ──────────────────────────────────────────────────────────────
-- «exclusive»: at most one job waiting or running, so the worker's hourly timer neither piles them up nor runs
-- two sweeps at once. A pass may run longer than pg-boss's default 15 minutes on a large bucket: it expires after
-- an hour, when the next one is asked for.

SELECT pgboss.create_queue('storage.sweep',
  '{"policy":"exclusive","retryLimit":2,"retryDelay":60,"retryBackoff":true,"expireInSeconds":3600,"deadLetter":"system.dead_letter"}'::jsonb);

-- ─── 7. Proof ──────────────────────────────────────────────────────────────

DO $$
DECLARE
  v_role text;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM storage.buckets
    WHERE id = 'tenant-files' AND NOT public AND file_size_limit = 4194304
      AND allowed_mime_types = ARRAY['image/png', 'image/webp']
  ) THEN
    RAISE EXCEPTION 'D75: the tenant-files bucket must exist, be private and take 4 MiB of PNG or WebP';
  END IF;
  IF NOT (SELECT relrowsecurity AND relforcerowsecurity FROM pg_class WHERE oid = 'public.stored_files'::regclass) THEN
    RAISE EXCEPTION 'D75: stored_files must have RLS enabled and forced';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'stored_files' AND cmd IN ('DELETE', 'ALL') AND permissive = 'PERMISSIVE'
  ) THEN
    RAISE EXCEPTION 'D75: stored_files takes no permissive DELETE policy (soft delete only)';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_proc
    WHERE oid IN ('public.stored_file_guard()'::regprocedure, 'public.storage_unknown_keys(text[])'::regprocedure,
                  'public.storage_purge(integer)'::regprocedure)
      AND NOT (prosecdef AND proconfig @> ARRAY['search_path=""'])
  ) THEN
    RAISE EXCEPTION 'D75: the guard and the sweep functions are SECURITY DEFINER with an empty search_path';
  END IF;
  -- The sweep's functions read past stored_files' FORCE RLS only as an owner that bypasses it. Without that,
  -- storage_unknown_keys would see no row and call every key unknown, and the sweep would delete every old object.
  IF EXISTS (
    SELECT 1 FROM pg_proc p JOIN pg_roles r ON r.oid = p.proowner
    WHERE p.oid IN ('public.storage_unknown_keys(text[])'::regprocedure, 'public.storage_purge(integer)'::regprocedure)
      AND NOT (r.rolbypassrls OR r.rolsuper)
  ) THEN
    RAISE EXCEPTION 'D75: the sweep functions need an owner that bypasses RLS';
  END IF;
  -- With RLS off, «no policy» would let every grant through: both tables keep it on.
  IF (SELECT count(*) FROM pg_class
      WHERE oid IN ('storage.objects'::regclass, 'storage.buckets'::regclass) AND relrowsecurity) <> 2 THEN
    RAISE EXCEPTION 'D75: storage.objects and storage.buckets must keep row level security on';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'storage' AND tablename IN ('objects', 'buckets')
      AND roles && ARRAY['anon', 'authenticated', 'public']::name[]
  ) THEN
    RAISE EXCEPTION 'D75: storage.objects and storage.buckets take no policy for anon or authenticated';
  END IF;
  FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated', 'worker_app'] LOOP
    IF has_table_privilege(v_role, 'public.stored_files', 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE') THEN
      RAISE EXCEPTION 'D75: % holds a privilege on stored_files', v_role;
    END IF;
  END LOOP;
  IF has_table_privilege('service_role', 'public.stored_files', 'INSERT, UPDATE, DELETE, TRUNCATE') THEN
    RAISE EXCEPTION 'D75: service_role only reads stored_files';
  END IF;
  IF has_table_privilege('prisma_app', 'public.stored_files', 'DELETE, TRUNCATE')
     OR has_column_privilege('prisma_app', 'public.stored_files', 'purged_at', 'UPDATE')
     OR has_column_privilege('prisma_app', 'public.stored_files', 'created_by', 'INSERT') THEN
    RAISE EXCEPTION 'D75: prisma_app may only insert and soft-delete stored_files';
  END IF;
  IF has_function_privilege('prisma_app', 'public.storage_purge(integer)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.storage_unknown_keys(text[])', 'EXECUTE')
     OR NOT has_function_privilege('worker_app', 'public.storage_purge(integer)', 'EXECUTE') THEN
    RAISE EXCEPTION 'D75: only worker_app executes the sweep functions';
  END IF;
END;
$$;

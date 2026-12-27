-- D18, D40 (Phase 11 PR 7h-1): each person's display preferences (the user's
-- decisions of 2026-12-27, ROADMAP).
--
-- What changes:
-- - user_display_preferences: one row per person and company, with the theme
--   mode, more contrast, reduced motion and reduced transparency. Each value
--   is a closed list, and its default is what a person without a row sees:
--   what their device asks for. PR 7h-2 adds the font size and the density.
-- - A person reads and writes only their own row; no administrator reads other
--   people's (a preference may hint at a health condition). There is no
--   DELETE: going back to the defaults updates the row.
--
-- Only prisma_app reaches the table, by column (lib/auth/current-user.ts
-- reads it with the session's person, lib/preferences/display-preferences.ts
-- writes it), always with the session's claims, so RLS decides. anon,
-- authenticated, service_role and worker_app hold nothing (D77): the Data API
-- does not serve it.
--
-- The table's only foreign key is the person's, which carries the tenant's
-- (users.tenant_id). It has no ON DELETE action: nothing removes these rows on
-- its own. A restore deletes and puts back every table of the tenant, this one
-- included (tenant_backup_tables), with the foreign keys checked at the end.

-- ─── 1. The table ───────────────────────────────────────────────────────────

-- The lists are THEME_MODES and CONTRAST_MODES (lib/theme/tokens.ts) and REDUCE_MODES (lib/preferences/display.ts);
-- display-preferences.test.ts (integration) compares them.
CREATE TABLE public.user_display_preferences (
  tenant_id         uuid        NOT NULL,
  user_id           uuid        NOT NULL,
  theme_mode        text        NOT NULL DEFAULT 'system',
  contrast_mode     text        NOT NULL DEFAULT 'auto',
  motion_mode       text        NOT NULL DEFAULT 'system',
  transparency_mode text        NOT NULL DEFAULT 'system',
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT user_display_preferences_pkey PRIMARY KEY (tenant_id, user_id),
  CONSTRAINT user_display_preferences_user_fkey FOREIGN KEY (tenant_id, user_id)
    REFERENCES public.users (tenant_id, id),
  CONSTRAINT user_display_preferences_theme_mode_check CHECK (theme_mode IN ('system', 'light', 'dark')),
  CONSTRAINT user_display_preferences_contrast_mode_check CHECK (contrast_mode IN ('auto', 'more')),
  CONSTRAINT user_display_preferences_motion_mode_check CHECK (motion_mode IN ('system', 'reduce')),
  CONSTRAINT user_display_preferences_transparency_mode_check CHECK (transparency_mode IN ('system', 'reduce'))
);

CREATE TRIGGER user_display_preferences_updated_at BEFORE UPDATE ON public.user_display_preferences
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- ─── 2. Row level security and privileges ───────────────────────────────────

ALTER TABLE public.user_display_preferences ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_display_preferences FORCE ROW LEVEL SECURITY;

-- The person's own row in the session's tenant, and nothing else, for each command.
CREATE POLICY user_display_preferences_select ON public.user_display_preferences FOR SELECT TO prisma_app
  USING (
    tenant_id = (SELECT public.requesting_tenant_id())
    AND user_id = (SELECT public.current_app_user_id())
  );
CREATE POLICY user_display_preferences_insert ON public.user_display_preferences FOR INSERT TO prisma_app
  WITH CHECK (
    tenant_id = (SELECT public.requesting_tenant_id())
    AND user_id = (SELECT public.current_app_user_id())
  );
CREATE POLICY user_display_preferences_update ON public.user_display_preferences FOR UPDATE TO prisma_app
  USING (
    tenant_id = (SELECT public.requesting_tenant_id())
    AND user_id = (SELECT public.current_app_user_id())
  )
  WITH CHECK (
    tenant_id = (SELECT public.requesting_tenant_id())
    AND user_id = (SELECT public.current_app_user_id())
  );

-- The person and the timestamps never change: only the four values take an UPDATE.
REVOKE ALL ON public.user_display_preferences FROM PUBLIC, anon, authenticated, service_role, prisma_app, worker_app;
GRANT SELECT (tenant_id, user_id, theme_mode, contrast_mode, motion_mode, transparency_mode)
  ON public.user_display_preferences TO prisma_app;
GRANT INSERT (tenant_id, user_id, theme_mode, contrast_mode, motion_mode, transparency_mode)
  ON public.user_display_preferences TO prisma_app;
GRANT UPDATE (theme_mode, contrast_mode, motion_mode, transparency_mode)
  ON public.user_display_preferences TO prisma_app;

-- ─── 3. Checks ──────────────────────────────────────────────────────────────

DO $$
DECLARE
  v_table  constant regclass := 'public.user_display_preferences'::regclass;
  v_values constant text[]   := ARRAY['contrast_mode', 'motion_mode', 'theme_mode', 'transparency_mode'];
  v_role   text;
BEGIN
  IF NOT (SELECT c.relrowsecurity AND c.relforcerowsecurity FROM pg_class c WHERE c.oid = v_table) THEN
    RAISE EXCEPTION 'D18: user_display_preferences must have RLS enabled and forced';
  END IF;
  -- D77: postgres owns it, as every relation of public.
  IF (SELECT r.rolname FROM pg_class c JOIN pg_roles r ON r.oid = c.relowner WHERE c.oid = v_table) <> 'postgres' THEN
    RAISE EXCEPTION 'D77: postgres must own user_display_preferences';
  END IF;
  -- One policy per command it takes, for prisma_app alone, each about the session's own person; none for DELETE.
  IF (SELECT array_agg(p.cmd ORDER BY p.cmd) FROM pg_policies p
      WHERE p.schemaname = 'public' AND p.tablename = 'user_display_preferences') IS DISTINCT FROM ARRAY['INSERT', 'SELECT', 'UPDATE']
     OR EXISTS (
       SELECT 1 FROM pg_policies p
       WHERE p.schemaname = 'public' AND p.tablename = 'user_display_preferences'
         AND (p.roles <> ARRAY['prisma_app']::name[]
              -- Each clause it has: UPDATE has both, and a null one is not looked at.
              OR position('requesting_tenant_id()' IN p.qual) = 0
              OR position('current_app_user_id()' IN p.qual) = 0
              OR position('requesting_tenant_id()' IN p.with_check) = 0
              OR position('current_app_user_id()' IN p.with_check) = 0)
     ) THEN
    RAISE EXCEPTION 'D18: user_display_preferences takes the three own-row policies of prisma_app and no other';
  END IF;
  -- has_table_privilege('public', …) reads what PUBLIC holds; has_any_column_privilege also sees a column grant.
  FOREACH v_role IN ARRAY ARRAY['public', 'anon', 'authenticated', 'service_role', 'worker_app'] LOOP
    IF has_table_privilege(v_role, v_table, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
       OR has_any_column_privilege(v_role, v_table, 'SELECT, INSERT, UPDATE, REFERENCES') THEN
      RAISE EXCEPTION 'D77: % holds a privilege on user_display_preferences', v_role;
    END IF;
  END LOOP;
  IF has_table_privilege('prisma_app', v_table, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
     OR (SELECT array_agg(p.column_name::text ORDER BY p.column_name) FROM information_schema.column_privileges p
         WHERE p.table_schema = 'public' AND p.table_name = 'user_display_preferences'
           AND p.grantee = 'prisma_app' AND p.privilege_type = 'UPDATE') IS DISTINCT FROM v_values
     OR (SELECT array_agg(p.column_name::text ORDER BY p.column_name) FROM information_schema.column_privileges p
         WHERE p.table_schema = 'public' AND p.table_name = 'user_display_preferences'
           AND p.grantee = 'prisma_app' AND p.privilege_type = 'INSERT')
        IS DISTINCT FROM (SELECT array_agg(c ORDER BY c) FROM unnest(v_values || ARRAY['tenant_id', 'user_id']) AS c) THEN
    RAISE EXCEPTION 'D18: prisma_app inserts the person''s row and changes only its four values';
  END IF;
  -- The trigger's and the policies' functions keep an empty search_path.
  IF EXISTS (
    SELECT 1 FROM pg_proc p
    WHERE p.oid IN ('public.set_updated_at()'::regprocedure, 'public.requesting_tenant_id()'::regprocedure,
                    'public.current_app_user_id()'::regprocedure)
      AND NOT coalesce(p.proconfig @> ARRAY['search_path=""'], false)
  ) THEN
    RAISE EXCEPTION 'D77: the functions user_display_preferences uses must have an empty search_path';
  END IF;
END;
$$;

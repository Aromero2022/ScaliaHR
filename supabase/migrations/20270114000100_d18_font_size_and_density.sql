-- D18, D40 (Phase 11 PR 7h-2): each person's font size and density, the last
-- two display preferences (the user's decisions of 2026-12-27, ROADMAP).
--
-- What changes: user_display_preferences gets font_size (100, 112.5 or 125 %
-- of the page's text) and density (today's paddings, or smaller ones). Each
-- value is a closed list, and its default is how the app looks today, so the
-- rows people already have keep what they see.
--
-- The app of before this migration keeps working while the new one deploys:
-- it names its four columns when it reads and writes, a new row takes the two
-- defaults, and an update leaves them as they are. The new app needs the
-- columns: apply this before it is deployed.
--
-- Nothing else moves: the three own-row policies, prisma_app as the only role
-- with a grant (by column, D77) and no DELETE are those of 20270113000100.

-- ─── 1. The columns ─────────────────────────────────────────────────────────

-- The lists are FONT_SIZES and DENSITIES (lib/preferences/display.ts); display-preferences.test.ts (integration)
-- compares them.
ALTER TABLE public.user_display_preferences
  ADD COLUMN font_size text NOT NULL DEFAULT 'normal',
  ADD COLUMN density   text NOT NULL DEFAULT 'comfortable',
  ADD CONSTRAINT user_display_preferences_font_size_check CHECK (font_size IN ('normal', 'large', 'extra_large')),
  ADD CONSTRAINT user_display_preferences_density_check CHECK (density IN ('comfortable', 'compact'));

-- ─── 2. Privileges ──────────────────────────────────────────────────────────

-- Everything is taken back and given again, by column: the six values take an UPDATE; the person and the timestamps
-- never do.
REVOKE ALL ON public.user_display_preferences FROM PUBLIC, anon, authenticated, service_role, prisma_app, worker_app;
GRANT SELECT (tenant_id, user_id, theme_mode, contrast_mode, motion_mode, transparency_mode, font_size, density)
  ON public.user_display_preferences TO prisma_app;
GRANT INSERT (tenant_id, user_id, theme_mode, contrast_mode, motion_mode, transparency_mode, font_size, density)
  ON public.user_display_preferences TO prisma_app;
GRANT UPDATE (theme_mode, contrast_mode, motion_mode, transparency_mode, font_size, density)
  ON public.user_display_preferences TO prisma_app;

-- ─── 3. Checks ──────────────────────────────────────────────────────────────

DO $$
DECLARE
  v_table  constant regclass := 'public.user_display_preferences'::regclass;
  v_values constant text[]   := ARRAY['contrast_mode', 'density', 'font_size', 'motion_mode', 'theme_mode', 'transparency_mode'];
  v_row    constant text[]   := v_values || ARRAY['tenant_id', 'user_id'];
  v_role   text;
BEGIN
  IF NOT (SELECT c.relrowsecurity AND c.relforcerowsecurity FROM pg_class c WHERE c.oid = v_table) THEN
    RAISE EXCEPTION 'D18: user_display_preferences must have RLS enabled and forced';
  END IF;
  -- D77: postgres owns it, as every relation of public.
  IF (SELECT r.rolname FROM pg_class c JOIN pg_roles r ON r.oid = c.relowner WHERE c.oid = v_table) <> 'postgres' THEN
    RAISE EXCEPTION 'D77: postgres must own user_display_preferences';
  END IF;
  -- The policies of 20270113000100: one per command it takes, for prisma_app alone, each about the session's own
  -- person; none for DELETE.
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
  -- Six values, each required, with a default and its CHECK; what each list holds is display-preferences.test.ts's.
  IF (SELECT array_agg(c.column_name::text ORDER BY c.column_name) FROM information_schema.columns c
      WHERE c.table_schema = 'public' AND c.table_name = 'user_display_preferences'
        AND c.column_name = ANY (v_values) AND c.is_nullable = 'NO' AND c.column_default IS NOT NULL) IS DISTINCT FROM v_values
     OR (SELECT array_agg(a.attname::text ORDER BY a.attname)
         FROM pg_constraint k JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = ANY (k.conkey)
         WHERE k.conrelid = v_table AND k.contype = 'c' AND k.convalidated) IS DISTINCT FROM v_values THEN
    RAISE EXCEPTION 'D18: each value of user_display_preferences is required and has a default and one CHECK';
  END IF;
  -- has_table_privilege('public', …) reads what PUBLIC holds; has_any_column_privilege also sees a column grant.
  FOREACH v_role IN ARRAY ARRAY['public', 'anon', 'authenticated', 'service_role', 'worker_app'] LOOP
    IF has_table_privilege(v_role, v_table, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
       OR has_any_column_privilege(v_role, v_table, 'SELECT, INSERT, UPDATE, REFERENCES') THEN
      RAISE EXCEPTION 'D77: % holds a privilege on user_display_preferences', v_role;
    END IF;
  END LOOP;
  -- prisma_app: nothing on the whole table; by column, it changes the six values and reads and inserts those and whose they are.
  IF has_table_privilege('prisma_app', v_table, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
     OR has_any_column_privilege('prisma_app', v_table, 'REFERENCES')
     OR EXISTS (
       SELECT 1
       FROM (VALUES ('UPDATE', v_values), ('INSERT', v_row), ('SELECT', v_row)) AS want (privilege, cols)
       WHERE (SELECT array_agg(p.column_name::text ORDER BY p.column_name) FROM information_schema.column_privileges p
              WHERE p.table_schema = 'public' AND p.table_name = 'user_display_preferences'
                AND p.grantee = 'prisma_app' AND p.privilege_type = want.privilege)
             IS DISTINCT FROM (SELECT array_agg(c ORDER BY c) FROM unnest(want.cols) AS c)
     ) THEN
    RAISE EXCEPTION 'D18: prisma_app reads and inserts the person''s row and changes only its six values';
  END IF;
END;
$$;

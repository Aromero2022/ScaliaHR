-- D10, D18, D59, D62 (Phase 11, ARCO of the preferences): the ARCO export
-- carries what each person keeps for themself, and anonymizing the person
-- deletes it (the user's decisions of 2026-12-27, ROADMAP).
--
-- What each person keeps for themself: how they see the app
-- (user_display_preferences), the notices they turned on or off
-- (notification_preferences) and their favorite tools
-- (admin_tool_favorites).
--
-- 1. export_user_data gains the key `preferences`, with stored codes; the app
--    writes the file's Spanish section from it (lib/arco/export.ts). Each
--    column is named: a new one is not exported by accident, and
--    notification_preferences.unsubscribe_version stays unread (20261130050000).
--    Someone else's export now needs an open `acceso` request about them: no
--    administrator reads another person's display preferences otherwise, which
--    may hint at a health condition (20270113000100).
-- 2. A trigger on users deletes the three when the person goes from not
--    anonymized to anonymized, as users_ec_pending_changes_anonymize empties
--    the pending changes (20261221000100). It is the one exception to «rows
--    are never deleted» in these tables, and it happens only in the database:
--    no app role gets DELETE.
-- 3. The rows of whoever is already anonymized go too.
--
-- The app of before this migration keeps working while the new one deploys: it
-- exports only from an open request, and `preferences` reaches its file as
-- stored. The new app needs this function (without the key it exports nothing):
-- apply this before it is deployed.

-- ─── 1. export_user_data ────────────────────────────────────────────────────

-- The body is that of 20261224000300 plus the open request and `preferences`.
CREATE OR REPLACE FUNCTION public.export_user_data(p_user_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant_id   uuid;
  v_actor_id    uuid;
  v_result      jsonb := '{}'::jsonb;
  v_user        jsonb;
  v_jobs        jsonb;
  v_comp        jsonb;
  v_pi          jsonb;
  v_preferences jsonb;
BEGIN
  SELECT u.id, u.tenant_id INTO v_actor_id, v_tenant_id
  FROM public.users u
  WHERE u.auth_uid = auth.uid()
    AND u.tenant_id = public.requesting_tenant_id()
  LIMIT 1;

  IF v_actor_id IS NULL THEN
    RAISE EXCEPTION 'Caller not found';
  END IF;

  IF v_actor_id <> p_user_id AND NOT public.is_tenant_admin() THEN
    RAISE EXCEPTION 'Only the data subject or a tenant admin can export user data';
  END IF;

  SELECT to_jsonb(u.*) INTO v_user
    FROM public.users u
    WHERE u.id = p_user_id AND u.tenant_id = v_tenant_id;

  IF v_user IS NULL THEN
    RAISE EXCEPTION 'User not found: %', p_user_id;
  END IF;

  IF v_actor_id <> p_user_id AND NOT EXISTS (
    SELECT 1 FROM public.arco_requests r
    WHERE r.tenant_id = v_tenant_id
      AND r.subject_id = p_user_id
      AND r.request_type = 'acceso'
      AND r.status IN ('pending', 'in_progress')
  ) THEN
    RAISE EXCEPTION 'An open acceso ARCO request for this user is required';
  END IF;

  SELECT coalesce(jsonb_agg(to_jsonb(j.*) ORDER BY j.start_date DESC), '[]'::jsonb)
    INTO v_jobs
    FROM public.ec_job_information j
    WHERE j.user_id = p_user_id AND j.tenant_id = v_tenant_id;

  SELECT coalesce(jsonb_agg(to_jsonb(c.*) ORDER BY c.start_date DESC), '[]'::jsonb)
    INTO v_comp
    FROM public.ec_compensation c
    WHERE c.user_id = p_user_id AND c.tenant_id = v_tenant_id;

  SELECT coalesce(jsonb_agg(to_jsonb(p.*) ORDER BY p.start_date DESC), '[]'::jsonb)
    INTO v_pi
    FROM public.ec_personal_information p
    WHERE p.user_id = p_user_id AND p.tenant_id = v_tenant_id;

  v_preferences := jsonb_build_object(
    -- Null when the person never saved «Apariencia».
    'display', (
      SELECT jsonb_build_object(
        'theme', d.theme_mode, 'contrast', d.contrast_mode, 'fontSize', d.font_size,
        'density', d.density, 'motion', d.motion_mode, 'transparency', d.transparency_mode)
      FROM public.user_display_preferences d
      WHERE d.user_id = p_user_id AND d.tenant_id = v_tenant_id),
    -- Their own rows, never the company's (user_id is null there); a null `enabled` follows the company: not a choice.
    'notifications', (
      SELECT coalesce(jsonb_agg(
        jsonb_build_object('event_type', n.event_type, 'channel', n.channel, 'enabled', n.enabled)
        ORDER BY n.event_type, n.channel), '[]'::jsonb)
      FROM public.notification_preferences n
      WHERE n.user_id = p_user_id AND n.tenant_id = v_tenant_id AND n.enabled IS NOT NULL),
    -- The unmarked ones too: their rows are still kept, with the date.
    'favorite_tools', (
      SELECT coalesce(jsonb_agg(
        jsonb_build_object('tool_id', f.tool_id, 'created_at', f.created_at, 'deleted_at', f.deleted_at)
        ORDER BY f.created_at, f.tool_id), '[]'::jsonb)
      FROM public.admin_tool_favorites f
      WHERE f.user_id = p_user_id AND f.tenant_id = v_tenant_id)
  );

  v_result := jsonb_build_object(
    'user',                 v_user,
    'job_information',      v_jobs,
    'compensation',         v_comp,
    'personal_information', v_pi,
    'preferences',          v_preferences,
    'exported_at',          now()::text
  );

  RETURN v_result;
END;
$$;

-- The app calls it with the administrator's session, and no other code of ours does: service_role and prisma_app lose their grants
-- (prisma_app is a member of authenticated, and keeps what authenticated has).
REVOKE ALL ON FUNCTION public.export_user_data(uuid) FROM PUBLIC, anon, authenticated, service_role, prisma_app;
GRANT EXECUTE ON FUNCTION public.export_user_data(uuid) TO authenticated;

-- ─── 2. Anonymizing deletes the three ───────────────────────────────────────

CREATE FUNCTION public.personal_preferences_anonymize()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  -- The owner is outside RLS, so FORCE and the no-DELETE policies of the three do not hide a row from it.
  DELETE FROM public.user_display_preferences d WHERE d.tenant_id = NEW.tenant_id AND d.user_id = NEW.id;
  DELETE FROM public.notification_preferences n WHERE n.tenant_id = NEW.tenant_id AND n.user_id = NEW.id;
  DELETE FROM public.admin_tool_favorites f WHERE f.tenant_id = NEW.tenant_id AND f.user_id = NEW.id;
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.personal_preferences_anonymize() FROM PUBLIC, anon, authenticated, service_role, prisma_app;

CREATE TRIGGER users_personal_preferences_anonymize
  AFTER UPDATE OF is_anonymized ON public.users
  FOR EACH ROW
  WHEN (NEW.is_anonymized AND NOT OLD.is_anonymized)
  EXECUTE FUNCTION public.personal_preferences_anonymize();

-- ─── 3. Whoever is already anonymized ───────────────────────────────────────

-- backfill:begin
DELETE FROM public.user_display_preferences d USING public.users u
  WHERE u.tenant_id = d.tenant_id AND u.id = d.user_id AND u.is_anonymized;
DELETE FROM public.notification_preferences n USING public.users u
  WHERE u.tenant_id = n.tenant_id AND u.id = n.user_id AND u.is_anonymized;
DELETE FROM public.admin_tool_favorites f USING public.users u
  WHERE u.tenant_id = f.tenant_id AND u.id = f.user_id AND u.is_anonymized;
-- backfill:end

-- ─── 4. Checks ──────────────────────────────────────────────────────────────

DO $$
DECLARE
  v_export  constant regprocedure := 'public.export_user_data(uuid)'::regprocedure;
  v_trigger constant regprocedure := 'public.personal_preferences_anonymize()'::regprocedure;
  v_role    text;
  v_table   text;
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_proc p JOIN pg_roles r ON r.oid = p.proowner
    WHERE p.oid IN (v_export, v_trigger)
      AND (r.rolname <> 'postgres' OR NOT p.prosecdef OR p.proconfig IS DISTINCT FROM ARRAY['search_path=""'])
  ) THEN
    RAISE EXCEPTION 'D10: both functions are SECURITY DEFINER, owned by postgres, with an empty search_path';
  END IF;
  -- The three tables force RLS and have no policy that lets a row be deleted: without this attribute the trigger would
  -- delete nothing, and say nothing.
  IF NOT (SELECT r.rolbypassrls OR r.rolsuper FROM pg_roles r WHERE r.rolname = 'postgres') THEN
    RAISE EXCEPTION 'D10: the owner of personal_preferences_anonymize must be outside RLS';
  END IF;
  -- Each function's own grants: prisma_app is a member of authenticated, so it still reaches export_user_data through it,
  -- where the function asks for the same person and the same open request.
  IF EXISTS (
    SELECT 1 FROM (VALUES (v_export, ARRAY['authenticated', 'postgres']), (v_trigger, ARRAY['postgres'])) AS want (fn, roles)
    WHERE (SELECT array_agg(CASE WHEN g.grantee = 0 THEN 'PUBLIC' ELSE g.grantee::regrole::text END ORDER BY g.grantee::regrole::text)
           FROM pg_proc p CROSS JOIN LATERAL aclexplode(p.proacl) g WHERE p.oid = want.fn) IS DISTINCT FROM want.roles
  ) THEN
    RAISE EXCEPTION 'D77: authenticated executes export_user_data, and nobody executes personal_preferences_anonymize';
  END IF;
  -- Enabled, once per row, only on the change from not anonymized to anonymized.
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger t
    WHERE t.tgrelid = 'public.users'::regclass AND t.tgname = 'users_personal_preferences_anonymize'
      AND t.tgfoid = v_trigger AND t.tgenabled = 'O'
      AND pg_get_triggerdef(t.oid) LIKE '% AFTER UPDATE OF is_anonymized ON public.users FOR EACH ROW WHEN ((new.is_anonymized AND (NOT old.is_anonymized))) %'
  ) THEN
    RAISE EXCEPTION 'D10: users_personal_preferences_anonymize must fire when a person becomes anonymized, and only then';
  END IF;
  FOREACH v_table IN ARRAY ARRAY['user_display_preferences', 'notification_preferences', 'admin_tool_favorites'] LOOP
    FOREACH v_role IN ARRAY ARRAY['public', 'anon', 'authenticated', 'prisma_app', 'worker_app'] LOOP
      IF has_table_privilege(v_role, format('public.%I', v_table), 'DELETE, TRUNCATE') THEN
        RAISE EXCEPTION 'D10: % may delete rows of %', v_role, v_table;
      END IF;
    END LOOP;
  END LOOP;
  IF EXISTS (SELECT 1 FROM public.users u WHERE u.is_anonymized AND (
       EXISTS (SELECT 1 FROM public.user_display_preferences d WHERE d.tenant_id = u.tenant_id AND d.user_id = u.id)
       OR EXISTS (SELECT 1 FROM public.notification_preferences n WHERE n.tenant_id = u.tenant_id AND n.user_id = u.id)
       OR EXISTS (SELECT 1 FROM public.admin_tool_favorites f WHERE f.tenant_id = u.tenant_id AND f.user_id = u.id))) THEN
    RAISE EXCEPTION 'D10: an anonymized person still has preferences';
  END IF;
END;
$$;

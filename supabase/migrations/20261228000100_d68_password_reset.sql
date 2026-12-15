-- D68 (Phase 11 PR 6d-2, item 7c, decision 16 as amended on 2026-12-15): «Olvidé
-- mi contraseña». The link is made by Auth and sent by the worker through the
-- email adapter (D20), never by Auth itself:
--
--   web (requestPasswordReset) --email.send job {tenantId, userId}--> worker
--   worker: password_reset_prepare (the address, the tenant's slug, a marker
--           of 10 s) -> Auth POST /recover with the public anon key
--   Auth:   writes the recovery token, calls send_email_hook in its own
--           transaction; the hook accepts only while the marker is set, stamps
--           the acceptance and answers {} (Auth sends nothing)
--   worker: password_reset_token (the live token, once, within 60 s of the
--           acceptance) -> the tenant's link, rendered and sent at once; the
--           token is never written to a job, an output or a log
--
-- 1. account_security_states gains recovery_requested_until (the worker's
--    marker) and recovery_accepted_at (the hook's stamp, cleared when the
--    worker reads the token). The table keeps its grants: none for an app role.
--
-- 2. password_reset_account(auth uid): the one rule of who may get a link, so
--    the web's lookup, the worker and the hook cannot drift apart. An account
--    that is not SSO and not deleted in Auth, with an address outside the
--    reserved domain of 6c, an active membership in its tenant, a person who
--    is not deleted, anonymized, inactive or terminated, a tenant that is not
--    suspended (D21), and the tenant's switch self_service_reset_enabled on.
--    Executable by no role.
--
-- 3. password_reset_target(tenant slug, email, employee number), prisma_app
--    only: the account a request names, found as 6c's sign-in finds it (an
--    email unique in the instance, D57, or a number within the tenant the
--    host or the company code named), under the tenant's identifier policy,
--    and only if password_reset_account allows it. The web enqueues a job
--    only when it answers a row, and answers the same either way.
--
-- 4. password_reset_prepare(tenant, user), worker_app only: the address and
--    the slug, and the marker set by compare-and-set (ready true). No row when
--    the account may not get a link; ready false, with no address, while a
--    marker is pending, while the hook's acceptance is under 60 s old, or when
--    Auth recorded a recovery for the account in the last 60 s (meant to
--    match Auth's max_frequency on the hosted project, a Phase 23 check): a
--    first attempt is then a repeat whose link stands, and a retry waits for
--    the window.
--
-- 5. send_email_hook(event), Auth's Send Email Hook, supabase_auth_admin only:
--    - recovery: accepted while the marker is set and the account may get a
--      link; the marker is cleared and the acceptance stamped; anything else
--      is refused with 403, so a direct call to Auth's public /recover can no
--      longer make or rotate a token outside the app's limiter;
--    - every other type (signup, invite, magiclink, email_change,
--      email_change_current, email_change_new, email, reauthentication, the
--      *_notification types, and any type Auth adds) is refused with 422.
--    It reads no address and no token field, and turns any error into a
--    fixed answer: Postgres's own text never reaches Auth's log or answer.
--
-- 6. password_reset_token(tenant, user), worker_app only: the recovery token
--    Auth stored, once (it clears the stamp), only within 60 s of the hook's
--    acceptance and of Auth's recovery_sent_at, and only a plain token hash
--    (56 hexadecimal characters: never a PKCE one).
--
-- 7. account_password_reset_completed(session id, ip, user agent), prisma_app
--    only, in the account's own scope: refuses unless the session is the
--    caller's own, began with a recovery link (amr otp or recovery), and the
--    password was set in it (password_changed_at, written by 6b-1's trigger,
--    not earlier than the session). Then clears the required change, the
--    lockout of 6d-1 (the account's and every address's), the marks of HR's
--    reset (6e) and of this flow, and writes PASSWORD_RESET_COMPLETED with no
--    password and no link.
--
-- 8. custom_access_token_hook. Auth's token_hash verification reports the
--    method otp, not recovery (checked against the local Auth v2.199.0): rule 1
--    (recovery refused while self-service is off) never matched it. Rules 1 to
--    3 now take otp and recovery as a recovery. And a session that began with a
--    recovery link gets the required change (password_change_required, with the
--    new claim password_reset true) until a password is set in it, so it reads
--    nothing (no tenant_id) and reaches only the change and the MFA step. The
--    send hook refuses every other email that makes an otp session (magic
--    link, email OTP, sign-up, invite, email change), so otp is a recovery.

-- ─── 1. The marker and the acceptance ────────────────────────────────────────
ALTER TABLE public.account_security_states
  ADD COLUMN recovery_requested_until timestamptz,
  ADD COLUMN recovery_accepted_at timestamptz;

-- ─── 2. Who may get a link ───────────────────────────────────────────────────
CREATE FUNCTION public.password_reset_account(p_auth_uid uuid)
RETURNS TABLE (user_id uuid, tenant_id uuid, email text, tenant_slug text)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT u.id, u.tenant_id, au.email::text, t.slug::text
  FROM auth.users au
  JOIN public.users u
    ON u.auth_uid = au.id
   AND u.deleted_at IS NULL
   AND NOT u.is_anonymized
   AND u.status NOT IN ('INACTIVE', 'TERMINATED')
  JOIN public.user_tenant_memberships m
    ON m.user_id = au.id
   AND m.tenant_id = u.tenant_id
   AND m.is_active
  JOIN public.tenants t
    ON t.id = u.tenant_id
   AND t.suspended_at IS NULL
  JOIN public.tenant_login_policies p
    ON p.tenant_id = u.tenant_id
   AND p.self_service_reset_enabled
  WHERE au.id = p_auth_uid
    AND NOT au.is_sso_user
    AND au.deleted_at IS NULL
    AND au.email IS NOT NULL
    AND au.email NOT LIKE '%@accounts.invalid';
$$;

REVOKE ALL ON FUNCTION public.password_reset_account(uuid) FROM PUBLIC, anon, authenticated, service_role, prisma_app;

-- ─── 3. The account a request names (the web) ────────────────────────────────
CREATE FUNCTION public.password_reset_target(p_tenant_slug text, p_email text, p_employee_id text)
RETURNS TABLE (user_id uuid, tenant_id uuid)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  -- A request names one identifier: with both, or neither, no row. An email: Auth's address is unique in the
  -- instance (D57) and stored in lower case. When the request names a tenant, the account must be of it; a tenant
  -- that signs in by number only takes no email (6c).
  SELECT a.user_id, a.tenant_id
  FROM auth.users au
  CROSS JOIN LATERAL public.password_reset_account(au.id) a
  JOIN public.tenant_login_policies p
    ON p.tenant_id = a.tenant_id
   AND p.login_identifier IN ('email', 'both')
  WHERE p_email IS NOT NULL
    AND p_employee_id IS NULL
    AND au.email = lower(btrim(p_email))
    AND (p_tenant_slug IS NULL OR a.tenant_slug = lower(btrim(p_tenant_slug)))
  UNION ALL
  -- An employee number: only within the tenant the request names, as login_email_for (6c).
  SELECT a.user_id, a.tenant_id
  FROM public.tenants t
  JOIN public.tenant_login_policies p
    ON p.tenant_id = t.id
   AND p.login_identifier IN ('employee_id', 'both')
  JOIN public.users u
    ON u.tenant_id = t.id
   AND u.employee_id IS NOT NULL
   AND lower(btrim(u.employee_id)) = lower(btrim(p_employee_id))
   AND u.auth_uid IS NOT NULL
  CROSS JOIN LATERAL public.password_reset_account(u.auth_uid) a
  WHERE p_employee_id IS NOT NULL
    AND p_email IS NULL
    AND p_tenant_slug IS NOT NULL
    AND t.slug = lower(btrim(p_tenant_slug))
    AND a.user_id = u.id;
$$;

REVOKE ALL ON FUNCTION public.password_reset_target(text, text, text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.password_reset_target(text, text, text) TO prisma_app;

-- ─── 4. The worker's marker ──────────────────────────────────────────────────
CREATE FUNCTION public.password_reset_prepare(p_tenant_id uuid, p_user_id uuid)
RETURNS TABLE (email text, tenant_slug text, ready boolean)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_auth  uuid;
  v_email text;
  v_slug  text;
BEGIN
  SELECT a.email, a.tenant_slug, u.auth_uid
  INTO v_email, v_slug, v_auth
  FROM public.users u
  CROSS JOIN LATERAL public.password_reset_account(u.auth_uid) a
  WHERE u.tenant_id = p_tenant_id AND u.id = p_user_id
    AND a.user_id = u.id AND a.tenant_id = u.tenant_id;
  IF v_email IS NULL THEN
    RETURN;
  END IF;

  -- Auth recorded a recovery for the account in the last 60 s: the link already sent stands, or a retry waits.
  IF EXISTS (
    SELECT 1 FROM auth.users au
    WHERE au.id = v_auth AND au.recovery_sent_at > pg_catalog.now() - interval '60 seconds'
  ) THEN
    RETURN QUERY SELECT NULL::text, NULL::text, false;
    RETURN;
  END IF;

  INSERT INTO public.account_security_states AS s (user_id, tenant_id, recovery_requested_until, updated_at)
  VALUES (p_user_id, p_tenant_id, pg_catalog.now() + interval '10 seconds', pg_catalog.now())
  ON CONFLICT (user_id) DO UPDATE
    SET recovery_requested_until = EXCLUDED.recovery_requested_until,
        updated_at = EXCLUDED.updated_at
    WHERE NOT COALESCE(s.recovery_requested_until > pg_catalog.now(), false)
      AND NOT COALESCE(s.recovery_accepted_at > pg_catalog.now() - interval '60 seconds', false);
  IF NOT FOUND THEN
    -- A marker is pending, or the hook accepted one less than 60 s ago.
    RETURN QUERY SELECT NULL::text, NULL::text, false;
    RETURN;
  END IF;

  RETURN QUERY SELECT v_email, v_slug, true;
END;
$$;

REVOKE ALL ON FUNCTION public.password_reset_prepare(uuid, uuid) FROM PUBLIC, anon, authenticated, service_role, prisma_app;
GRANT EXECUTE ON FUNCTION public.password_reset_prepare(uuid, uuid) TO worker_app;

-- ─── 5. Auth's Send Email Hook ───────────────────────────────────────────────
CREATE FUNCTION public.send_email_hook(event jsonb)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF event #>> '{email_data,email_action_type}' = 'recovery' THEN
    -- The user's id compared as text: no cast of a field of the payload can fail here.
    UPDATE public.account_security_states s
       SET recovery_requested_until = NULL,
           recovery_accepted_at = pg_catalog.now(),
           updated_at = pg_catalog.now()
      FROM public.users u
     WHERE u.auth_uid::text = event #>> '{user,id}'
       AND s.user_id = u.id
       AND s.tenant_id = u.tenant_id
       AND s.recovery_requested_until > pg_catalog.now()
       AND EXISTS (
         SELECT 1 FROM public.password_reset_account(u.auth_uid) a
         WHERE a.user_id = u.id AND a.tenant_id = u.tenant_id
       );
    IF FOUND THEN
      RETURN '{}'::jsonb;
    END IF;
    RETURN pg_catalog.jsonb_build_object('error', pg_catalog.jsonb_build_object(
      'http_code', 403, 'message', 'Password recovery is requested through the app.'));
  END IF;

  RETURN pg_catalog.jsonb_build_object('error', pg_catalog.jsonb_build_object(
    'http_code', 422, 'message', 'This email is not sent.'));
EXCEPTION WHEN OTHERS THEN
  -- The SQLSTATE alone reaches Postgres's log (never the error's text, which could quote the payload): Auth logs
  -- only the fixed answer.
  RAISE WARNING 'send_email_hook failed: %', SQLSTATE;
  RETURN pg_catalog.jsonb_build_object('error', pg_catalog.jsonb_build_object(
    'http_code', 500, 'message', 'The email could not be prepared.'));
END;
$$;

REVOKE ALL ON FUNCTION public.send_email_hook(jsonb) FROM PUBLIC, anon, authenticated, service_role, prisma_app;
GRANT EXECUTE ON FUNCTION public.send_email_hook(jsonb) TO supabase_auth_admin;

-- ─── 6. The live token, once (the worker) ────────────────────────────────────
CREATE FUNCTION public.password_reset_token(p_tenant_id uuid, p_user_id uuid)
RETURNS text
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_token text;
BEGIN
  UPDATE public.account_security_states s
     SET recovery_accepted_at = NULL,
         updated_at = pg_catalog.now()
   WHERE s.tenant_id = p_tenant_id
     AND s.user_id = p_user_id
     AND s.recovery_accepted_at > pg_catalog.now() - interval '60 seconds';
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT au.recovery_token
  INTO v_token
  FROM public.users u
  JOIN auth.users au ON au.id = u.auth_uid
  WHERE u.tenant_id = p_tenant_id
    AND u.id = p_user_id
    AND au.recovery_sent_at > pg_catalog.now() - interval '60 seconds'
    AND au.recovery_token ~ '^[0-9a-f]{56}$';
  RETURN v_token;
END;
$$;

REVOKE ALL ON FUNCTION public.password_reset_token(uuid, uuid) FROM PUBLIC, anon, authenticated, service_role, prisma_app;
GRANT EXECUTE ON FUNCTION public.password_reset_token(uuid, uuid) TO worker_app;

-- ─── 7. The reset completed (the person's recovery session) ─────────────────
CREATE FUNCTION public.account_password_reset_completed(p_session_id uuid, p_ip inet, p_user_agent text)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant_id uuid;
  v_user_id   uuid;
  v_started   timestamptz;
  v_required  boolean;
  v_unlocked  boolean;
BEGIN
  SELECT a.tenant_id, a.user_id INTO v_tenant_id, v_user_id
  FROM public.session_account_tenant() a
  WHERE NOT a.tenant_suspended;
  IF v_user_id IS NULL THEN
    RETURN false;
  END IF;

  -- The caller's own session, begun by a recovery link.
  SELECT s.created_at INTO v_started
  FROM auth.sessions s
  WHERE s.id = p_session_id
    AND s.user_id = (SELECT auth.uid())
    AND EXISTS (
      SELECT 1 FROM auth.mfa_amr_claims c
      WHERE c.session_id = s.id AND c.authentication_method IN ('otp', 'recovery')
    );
  IF v_started IS NULL THEN
    RAISE EXCEPTION 'D68: the reset is completed only from the session its recovery link began'
      USING ERRCODE = '42501';
  END IF;

  -- A password set in that session (6b-1's trigger writes password_changed_at).
  SELECT st.must_change_password,
         COALESCE(st.locked_until > pg_catalog.now(), false)
           OR EXISTS (SELECT 1 FROM public.account_login_failures f
                      WHERE f.user_id = st.user_id AND f.locked_until > pg_catalog.now())
  INTO v_required, v_unlocked
  FROM public.account_security_states st
  WHERE st.user_id = v_user_id
    AND st.tenant_id = v_tenant_id
    AND st.password_changed_at >= v_started;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'D68: the reset is completed only once a password was set in its session'
      USING ERRCODE = '42501';
  END IF;

  UPDATE public.account_login_failures
     SET failures = 0, window_started_at = NULL, lock_step = 0, locked_until = NULL
   WHERE tenant_id = v_tenant_id AND user_id = v_user_id
     AND (failures <> 0 OR lock_step <> 0 OR locked_until IS NOT NULL);
  UPDATE public.account_security_states
     SET must_change_password = false,
         must_change_reason = NULL,
         temporary_password_expires_at = NULL,
         hr_recovery_pending_until = NULL,
         reset_link_sent_at = NULL,
         login_failures = 0,
         login_failures_since = NULL,
         locked_until = NULL,
         recovery_requested_until = NULL,
         recovery_accepted_at = NULL,
         updated_at = pg_catalog.now()
   WHERE tenant_id = v_tenant_id AND user_id = v_user_id;

  -- The tenant and the actor come from the session's claims (write_audit_log); no password, no link.
  PERFORM public.write_audit_log(NULL, NULL, 'PASSWORD_RESET_COMPLETED', 'password', NULL,
    pg_catalog.jsonb_build_object('required_cleared', v_required, 'unlocked', v_unlocked), p_ip, p_user_agent);
  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.account_password_reset_completed(uuid, inet, text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.account_password_reset_completed(uuid, inet, text) TO prisma_app;

-- ─── 8. The access token hook ────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.custom_access_token_hook(event jsonb)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  claims           jsonb;
  v_user_id        uuid;
  v_tenant_id      uuid;
  v_app_role       text;
  v_rbp_admin      boolean := false;
  v_person_id      uuid;
  v_mfa_all        boolean := false;
  v_self_service   boolean := true;
  v_state          public.account_security_states%ROWTYPE;
  v_method         text;
  v_recovery       boolean;
  v_session_start  numeric;
  v_first_method   text;
  v_withhold       boolean := false;
  v_max_age        smallint;
  v_policy_started timestamptz;
  v_change_required boolean := false;
  v_reset_pending  boolean := false;
BEGIN
  claims    := event->'claims';
  v_user_id := (event->>'user_id')::uuid;
  v_method  := event->>'authentication_method';
  -- D68 (6d-2): Auth's token_hash verification reports otp for a recovery link.
  v_recovery := COALESCE(v_method IN ('recovery', 'otp'), false);

  SELECT us.active_tenant_id INTO v_tenant_id
  FROM public.user_settings us
  JOIN public.user_tenant_memberships utm
    ON utm.user_id = us.user_id
   AND utm.tenant_id = us.active_tenant_id
   AND utm.is_active = true
  JOIN public.tenants t
    ON t.id = utm.tenant_id
   AND t.suspended_at IS NULL
  WHERE us.user_id = v_user_id;

  IF v_tenant_id IS NULL THEN
    SELECT utm.tenant_id INTO v_tenant_id
    FROM public.user_tenant_memberships utm
    JOIN public.tenants t
      ON t.id = utm.tenant_id
     AND t.suspended_at IS NULL
    WHERE utm.user_id = v_user_id
      AND utm.is_active = true
    ORDER BY utm.created_at
    LIMIT 1;
  END IF;

  IF v_tenant_id IS NOT NULL THEN
    SELECT utm.app_role INTO v_app_role
    FROM public.user_tenant_memberships utm
    WHERE utm.user_id = v_user_id
      AND utm.tenant_id = v_tenant_id
      AND utm.is_active = true;

    SELECT u.id, public.rbp_holds_admin_permission(v_tenant_id, u.id)
    INTO v_person_id, v_rbp_admin
    FROM public.users u
    WHERE u.auth_uid = v_user_id AND u.tenant_id = v_tenant_id;

    SELECT p.mfa_required_for = 'everyone', p.self_service_reset_enabled,
           p.password_max_age_days, p.policy_started_at
    INTO v_mfa_all, v_self_service, v_max_age, v_policy_started
    FROM public.tenant_login_policies p
    WHERE p.tenant_id = v_tenant_id;
    IF NOT FOUND THEN
      -- Fails closed: MFA for everyone (sign-in by email only is PR 6c's).
      v_mfa_all := true;
      v_self_service := true;
    END IF;

    IF v_person_id IS NOT NULL THEN
      SELECT * INTO v_state
      FROM public.account_security_states s
      WHERE s.user_id = v_person_id;
    END IF;

    -- The sign-in that began the session: the earliest entry of amr. An entry
    -- without a timestamp that counts sorts first and counts as a password
    -- sign-in before any instant (see the header). The nested CASE keeps the
    -- numeric cast away from anything that is not a number.
    SELECT e.ts, e.method
    INTO v_session_start, v_first_method
    FROM (
      SELECT CASE WHEN jsonb_typeof(a->'timestamp') = 'number' THEN
               CASE WHEN (a->'timestamp')::numeric BETWEEN 0 AND extract(epoch FROM now()) + 3600
                    THEN (a->'timestamp')::numeric END
             END AS ts,
             a->>'method' AS method
      FROM jsonb_array_elements(CASE WHEN jsonb_typeof(claims->'amr') = 'array' THEN claims->'amr' ELSE '[]'::jsonb END) a
    ) e
    ORDER BY e.ts NULLS FIRST
    LIMIT 1;
    IF v_session_start IS NULL THEN
      v_session_start := 0;
      v_first_method  := 'password';
    END IF;

    -- Rule 1.
    IF v_recovery
       AND NOT v_self_service
       AND NOT COALESCE(v_state.hr_recovery_pending_until > now(), false) THEN
      RETURN jsonb_build_object('error', jsonb_build_object(
        'http_code', 403, 'message', 'Password recovery is not available for this account.'));
    END IF;

    -- Rule 2.
    IF v_state.temporary_password_expires_at < now()
       AND v_state.must_change_password
       AND v_state.must_change_reason = 'reset'
       AND (v_method = 'password' OR (NOT v_recovery AND v_first_method = 'password')) THEN
      RETURN jsonb_build_object('error', jsonb_build_object(
        'http_code', 403, 'message', 'The temporary password has expired.'));
    END IF;

    -- Rule 3.
    IF v_state.reset_link_sent_at IS NOT NULL
       AND (v_method = 'password'
            OR (NOT v_recovery
                AND v_session_start < extract(epoch FROM v_state.reset_link_sent_at))) THEN
      RETURN jsonb_build_object('error', jsonb_build_object(
        'http_code', 403, 'message', 'Use the recovery link that was sent to you.'));
    END IF;

    -- Rule 4: MFA is required of the person and the token is not AAL2.
    v_withhold := claims->>'aal' IS DISTINCT FROM 'aal2'
                  AND (v_mfa_all OR COALESCE(v_rbp_admin, false));

    -- D68 (6d-2): a session begun by a recovery link has the required change until a password is set in it.
    v_reset_pending := v_person_id IS NOT NULL
      AND v_first_method IN ('recovery', 'otp')
      AND (v_state.password_changed_at IS NULL
           OR v_state.password_changed_at < to_timestamp(v_session_start));

    -- The required change (6b-2): the flag, or a password past the maximum
    -- age counted from the later of the recorded change and the policy's start.
    v_change_required := COALESCE(v_state.must_change_password, false)
      OR v_reset_pending
      OR (v_max_age IS NOT NULL
          AND v_person_id IS NOT NULL
          AND GREATEST(v_state.password_changed_at, v_policy_started)
              < now() - make_interval(days => v_max_age));
    v_withhold := v_withhold OR v_change_required;
  END IF;

  claims := jsonb_set(claims, '{tenant_id}', to_jsonb(CASE WHEN v_withhold THEN '' ELSE COALESCE(v_tenant_id::text, '') END));
  claims := jsonb_set(claims, '{app_role}',  to_jsonb(CASE WHEN v_withhold THEN 'employee' ELSE COALESCE(v_app_role, 'employee') END));
  claims := jsonb_set(claims, '{rbp_admin}', to_jsonb(COALESCE(v_rbp_admin, false)));
  claims := jsonb_set(claims, '{mfa_all}',   to_jsonb(COALESCE(v_mfa_all, false)));
  claims := jsonb_set(claims, '{password_change_required}', to_jsonb(COALESCE(v_change_required, false)));
  claims := jsonb_set(claims, '{password_reset}', to_jsonb(COALESCE(v_reset_pending, false)));

  event := jsonb_set(event, '{claims}', claims);
  RETURN event;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.custom_access_token_hook(jsonb) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.custom_access_token_hook(jsonb) FROM anon;
REVOKE EXECUTE ON FUNCTION public.custom_access_token_hook(jsonb) FROM authenticated;
-- CREATE OR REPLACE keeps the grants; restated so this file alone says who may call it.
REVOKE EXECUTE ON FUNCTION public.custom_access_token_hook(jsonb) FROM service_role;
REVOKE EXECUTE ON FUNCTION public.custom_access_token_hook(jsonb) FROM prisma_app;
GRANT  EXECUTE ON FUNCTION public.custom_access_token_hook(jsonb) TO supabase_auth_admin;

-- ─── 9. The proof ────────────────────────────────────────────────────────────
DO $$
DECLARE
  v_problem text;
  v_count integer;
BEGIN
  -- account_security_states keeps its grants: service_role reads it, no app role touches it (6b-1, 6d-1).
  SELECT string_agg(DISTINCT r.role || ' ' || p.priv, '; ')
  INTO v_problem
  FROM (VALUES ('anon'), ('authenticated'), ('service_role'), ('prisma_app'), ('supabase_auth_admin'),
               ('worker_app'), ('email_enqueuer')) AS r (role)
  CROSS JOIN (VALUES ('SELECT'), ('INSERT'), ('UPDATE'), ('DELETE')) AS p (priv)
  WHERE NOT (r.role = 'service_role' AND p.priv = 'SELECT')
    AND (has_table_privilege(r.role, 'public.account_security_states', p.priv)
         OR (p.priv <> 'DELETE' AND has_any_column_privilege(r.role, 'public.account_security_states', p.priv)));
  IF v_problem IS NOT NULL THEN
    RAISE EXCEPTION 'D68 (6d-2): unexpected privileges on account_security_states: %', v_problem;
  END IF;

  SELECT count(*)::integer INTO v_count
  FROM pg_catalog.pg_proc p
  WHERE p.pronamespace = 'public'::regnamespace
    AND p.proname IN ('password_reset_account', 'password_reset_target', 'password_reset_prepare', 'send_email_hook',
                      'password_reset_token', 'account_password_reset_completed');
  IF v_count <> 6 THEN
    RAISE EXCEPTION 'D68 (6d-2): % functions named as those of the reset, not 6', v_count;
  END IF;

  -- Each one: SECURITY DEFINER, owned by postgres, empty search_path, and executable by the one role it is
  -- for (the helper by none).
  SELECT string_agg(f.proname || ': ' || f.problem, '; ')
  INTO v_problem
  FROM (
    SELECT p.proname,
           CASE
             WHEN NOT p.prosecdef THEN 'not SECURITY DEFINER'
             WHEN pg_catalog.pg_get_userbyid(p.proowner) <> 'postgres' THEN 'not owned by postgres'
             WHEN p.proconfig IS DISTINCT FROM ARRAY['search_path=""'] THEN 'search_path is not empty'
             WHEN EXISTS (
               SELECT 1
               FROM (VALUES ('anon'), ('authenticated'), ('service_role'), ('prisma_app'), ('worker_app'),
                            ('email_enqueuer'), ('supabase_auth_admin')) AS r (role)
               WHERE has_function_privilege(r.role, p.oid, 'EXECUTE')
                 AND r.role IS DISTINCT FROM CASE p.proname
                   WHEN 'password_reset_target' THEN 'prisma_app'
                   WHEN 'account_password_reset_completed' THEN 'prisma_app'
                   WHEN 'password_reset_prepare' THEN 'worker_app'
                   WHEN 'password_reset_token' THEN 'worker_app'
                   WHEN 'send_email_hook' THEN 'supabase_auth_admin'
                 END
             ) THEN 'executable by another role'
             WHEN p.proname <> 'password_reset_account' AND NOT has_function_privilege(
               CASE p.proname
                 WHEN 'password_reset_target' THEN 'prisma_app'
                 WHEN 'account_password_reset_completed' THEN 'prisma_app'
                 WHEN 'password_reset_prepare' THEN 'worker_app'
                 WHEN 'password_reset_token' THEN 'worker_app'
                 WHEN 'send_email_hook' THEN 'supabase_auth_admin'
               END, p.oid, 'EXECUTE') THEN 'not executable by its role'
           END AS problem
    FROM pg_catalog.pg_proc p
    WHERE p.pronamespace = 'public'::regnamespace
      AND p.proname IN ('password_reset_account', 'password_reset_target', 'password_reset_prepare', 'send_email_hook',
                        'password_reset_token', 'account_password_reset_completed')
  ) f
  WHERE f.problem IS NOT NULL;
  IF v_problem IS NOT NULL THEN
    RAISE EXCEPTION 'D68 (6d-2): reset functions: %', v_problem;
  END IF;

  -- The access token hook: still supabase_auth_admin's alone.
  IF has_function_privilege('anon', 'public.custom_access_token_hook(jsonb)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.custom_access_token_hook(jsonb)', 'EXECUTE')
     OR has_function_privilege('service_role', 'public.custom_access_token_hook(jsonb)', 'EXECUTE')
     OR has_function_privilege('prisma_app', 'public.custom_access_token_hook(jsonb)', 'EXECUTE')
     OR NOT has_function_privilege('supabase_auth_admin', 'public.custom_access_token_hook(jsonb)', 'EXECUTE') THEN
    RAISE EXCEPTION 'D68 (6d-2): custom_access_token_hook is executable by a role other than supabase_auth_admin';
  END IF;
END;
$$;

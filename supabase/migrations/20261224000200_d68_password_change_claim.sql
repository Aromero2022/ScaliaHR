-- D68 (Phase 11 PR 6b-2, item 4, decision 9): the hook writes the claim
-- password_change_required.
--
-- Same as 20261223000300_d68_login_policy_hook.sql (refusals 1 to 3, rule 4's
-- MFA withholding, the claims tenant_id, app_role, rbp_admin and mfa_all),
-- plus:
--
-- - The claim password_change_required, always a boolean. It is true when the
--   account resolves to a tenant and either:
--   - account_security_states.must_change_password is set (decision 8's
--     'policy', «Pedir cambio de contraseña a todos»'s 'requested' and, from
--     PR 6d, HR's 'reset'); or
--   - the policy has a maximum age (password_max_age_days) and the base is
--     older than it. The base is the later of password_changed_at and
--     policy_started_at, so an account with no recorded change counts from
--     policy_started_at and nobody expires on the day expiry is turned on,
--     whatever the date of their last change. Expiry is off by default
--     (password_max_age_days NULL). There is no password history (decision 9:
--     pending for Phase 23).
-- - While the claim is true the hook writes tenant_id as '' (which
--   requesting_tenant_id() reads as NULL), and app_role is
--   'employee', as for a suspended tenant (D21) or rule 4. RLS then shows the
--   token nothing, through the app or in a direct call to the Data API. The
--   middleware sends the person to the required change, outside (protected);
--   the MFA step goes first when rule 4 also applies.
-- - A token with no tenant (no active membership, or a suspended tenant) gets
--   the claim false: there is nothing to withhold, and the step route refuses a
--   suspended tenant on its own (D21).
-- - Nothing here cuts a session that is open (adjustment b): a session gets the
--   claim at its next token, within the 900 s of jwt_expiry, and keeps it until
--   the change clears it.
-- - Grants unchanged: EXECUTE for supabase_auth_admin only.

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
  v_session_start  numeric;
  v_first_method   text;
  v_withhold       boolean := false;
  v_max_age        smallint;
  v_policy_started timestamptz;
  v_change_required boolean := false;
BEGIN
  claims    := event->'claims';
  v_user_id := (event->>'user_id')::uuid;
  v_method  := event->>'authentication_method';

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
    IF v_method = 'recovery'
       AND NOT v_self_service
       AND NOT COALESCE(v_state.hr_recovery_pending_until > now(), false) THEN
      RETURN jsonb_build_object('error', jsonb_build_object(
        'http_code', 403, 'message', 'Password recovery is not available for this account.'));
    END IF;

    -- Rule 2.
    IF v_state.temporary_password_expires_at < now()
       AND v_state.must_change_password
       AND v_state.must_change_reason = 'reset'
       AND (v_method = 'password' OR (v_method IS DISTINCT FROM 'recovery' AND v_first_method = 'password')) THEN
      RETURN jsonb_build_object('error', jsonb_build_object(
        'http_code', 403, 'message', 'The temporary password has expired.'));
    END IF;

    -- Rule 3.
    IF v_state.reset_link_sent_at IS NOT NULL
       AND (v_method = 'password'
            OR (v_method IS DISTINCT FROM 'recovery'
                AND v_session_start < extract(epoch FROM v_state.reset_link_sent_at))) THEN
      RETURN jsonb_build_object('error', jsonb_build_object(
        'http_code', 403, 'message', 'Use the recovery link that was sent to you.'));
    END IF;

    -- Rule 4: MFA is required of the person and the token is not AAL2.
    v_withhold := claims->>'aal' IS DISTINCT FROM 'aal2'
                  AND (v_mfa_all OR COALESCE(v_rbp_admin, false));

    -- The required change (6b-2): the flag, or a password past the maximum
    -- age counted from the later of the recorded change and the policy's start.
    v_change_required := COALESCE(v_state.must_change_password, false)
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

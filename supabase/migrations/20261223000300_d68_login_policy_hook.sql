-- D68 (Phase 11 PR 6b-1, items 4 and 5, decision 17): the access token hook
-- reads the tenant's login policy and the account's security state.
--
-- Same as 20261206000500_d63_rbp_keys_and_aal2_claim.sql (tenant, app_role,
-- rbp_admin; D21's suspended tenant gives no tenant), plus:
--
-- - The claim mfa_all: the tenant requires MFA of everyone
--   (tenant_login_policies.mfa_required_for = 'everyone'). When the tenant's
--   row is missing the hook fails closed: MFA for everyone. The backfill of
--   20261223000100 and createTenant keep the row there.
-- - Decision 17 and item 5: a token at AAL1 (claims.aal is not aal2) carries
--   no tenant_id when MFA is required of the person: mfa_all, or rbp_admin
--   under either value. RLS then shows it nothing, through the app or in a
--   direct call to the Data API. The claims rbp_admin and mfa_all stay, so the
--   middleware sends the person to the MFA step (D21 amended: the step routes
--   skip the tenant lookup). app_role is then 'employee', as for a token
--   with no tenant.
-- - Item 4's refusals, in order. The hook returns an error, so Auth issues no
--   token. claims.amr gives the method and instant of the sign-in that began
--   the session; on a renewal authentication_method is token_refresh (checked
--   against the local Auth, GoTrue v2.199.0). The rules run only when the
--   account resolves to a tenant (an active membership in a tenant that is
--   not suspended). Rule 1 depends on the tenant's setting and the token's
--   method, and its only exception (HR's recovery window) is in the account's
--   row; rules 2 and 3 need that row in account_security_states, so an account
--   without one never meets them and still meets rule 1.
--   1. A recovery token is refused when the tenant turned self-service off,
--      unless HR started a recovery whose hr_recovery_pending_until has not
--      passed.
--   2. An expired temporary password: a password token, and any later token of
--      a session that began with a password, are refused while the change the
--      reset requires is still pending (must_change_password with reason
--      reset; only the app's actions clear it). A recovery token passes.
--   3. After HR sent a recovery link (reset_link_sent_at), a password token,
--      and any later token of a session that began before that instant, are
--      refused. A recovery token passes, and so does any later token of a
--      session that began after that instant.
--   4. Any other token is issued, without tenant_id at AAL1 when MFA is
--      required of the person.
--   Nothing in PR 6b writes what rules 1 to 3 read: self-service off,
--   temporary_password_expires_at, the reason 'reset', hr_recovery_pending_until
--   and reset_link_sent_at come with PR 6d and 6e (6b-2 sets
--   must_change_password only with its own reasons). So in 6b they end no
--   session (adjustment b); the tests set them directly.
--   An amr timestamp counts only when it is a number from 0 to an hour past
--   now(), read as numeric (no float cast, so no value is out of range). An
--   entry without one sorts first, and then the session counts as one that
--   began before any instant and with a password: a rule never fails open, a
--   far-future value cannot make a session look newer, and the hook never
--   fails on it.
-- - Grants unchanged: EXECUTE for supabase_auth_admin only. The hook reads the
--   two tables as its owner (postgres), with no grant to supabase_auth_admin.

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

    SELECT p.mfa_required_for = 'everyone', p.self_service_reset_enabled
    INTO v_mfa_all, v_self_service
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
  END IF;

  claims := jsonb_set(claims, '{tenant_id}', to_jsonb(CASE WHEN v_withhold THEN '' ELSE COALESCE(v_tenant_id::text, '') END));
  claims := jsonb_set(claims, '{app_role}',  to_jsonb(CASE WHEN v_withhold THEN 'employee' ELSE COALESCE(v_app_role, 'employee') END));
  claims := jsonb_set(claims, '{rbp_admin}', to_jsonb(COALESCE(v_rbp_admin, false)));
  claims := jsonb_set(claims, '{mfa_all}',   to_jsonb(COALESCE(v_mfa_all, false)));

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

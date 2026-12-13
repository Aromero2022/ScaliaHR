-- D68 (Phase 11 PR 6b-2, item 4, decisions 7, 8 and 9): the person's side of
-- the password policy. A reader of tenant_login_policies and three writers of
-- account_security_states, all SECURITY DEFINER with an empty search_path,
-- schema-qualified names and EXECUTE for prisma_app only. No grant on either
-- table changes:
-- account_security_states is still reached only through its functions and the
-- trigger of 20261223000200, and tenant_login_policies only through the hook,
-- the reader below and (PR 6b-3) its policies.
--
-- 1. tenant_login_policy(p_tenant_slug): the policy a password must meet, for
--    the paths that set or check one («Cambiar contraseña», the required
--    change, the check at sign-in; «Olvidé mi contraseña» in PR 6d). Like D42's
--    tenant_time_zone(), but the tenant never comes from the caller's choice:
--    - with no slug, it is the tenant of the verified session's account
--      (session_account_tenant(): `sub` from the claims the server set, through
--      users.auth_uid);
--    - with a slug, it is the tenant of the request's host or company code, for
--      a path with no session yet (PR 6d).
--    With a slug, the slug decides even if there is a session: the app passes
--    one only on a path with no session (lib/auth/login-policy.ts passes none).
--    It always answers exactly one row with the same two columns. An unknown
--    slug, a suspended tenant, or a session with no active account gets the
--    platform's floor (decision 7: 8 characters, no symbol), so an answer says
--    nothing about whether a tenant exists. The policy comes from
--    tenant_login_policies alone (tenants and the session's account only find
--    the tenant), never from the old system_configurations key
--    security.password_policy. Only the columns those paths need: the maximum
--    age is the hook's alone.
--
-- 2. account_require_password_change(p_reason): decision 8. At sign-in through
--    the app, a password that falls short of the policy marks the person's own
--    account with the reason 'policy'. It refuses any other reason: 'requested'
--    is request_password_change_all()'s and 'reset' is HR's (PR 6d). Expiry
--    writes no reason: the hook works it out from the dates (20261224000200).
--    It answers true when the account is marked afterwards, also when it was
--    already (its pending reason stays), and false when the session has no
--    active account; the check at sign-in (lib/auth/sign-in-policy.ts) audits
--    only on true, and only a token without the claim gets that far.
--
-- 3. account_password_change_recorded(): after Auth accepted the person's new
--    password, records the change and clears the required change, whatever its
--    reason. The trigger on auth.users records the instant too, but never
--    clears the flag (20261223000200); this is the only function that does.
--    It answers false, writing nothing, when the session has no active account.
--    Its only caller is lib/auth/password-change.ts (a static test pins it),
--    which treats false as a change not recorded.
--
-- 4. request_password_change_all(): «Pedir cambio de contraseña a todos»,
--    ready for PR 6b-3, which calls it from its screen with its audit entry
--    PASSWORD_CHANGE_REQUESTED_ALL. It needs admin.manage_login_policy (edit),
--    which PR 6b-3 adds to the catalog, an AAL2 session and the tenant in the
--    claims; until then it refuses every caller. It marks every active account
--    of the tenant except the caller's own, and answers how many it marked
--    now (an account already marked keeps its reason and is not counted). For
--    a suspended tenant it marks nothing and answers 0.
--
-- The writers act only on the account of the session that calls them (2 and 3)
-- or on the caller's own tenant (4), and do nothing for a suspended tenant.
-- None of them overwrites a pending reason with another (the CHECK
-- account_security_states_reason_with_flag writes the flag and the reason
-- together): the hook's rule 2 needs the reason 'reset' to stay while the
-- change it asks for is pending. Clearing (3) ends any reason.

-- ─── 1. The policy a password must meet ─────────────────────────────────────
CREATE FUNCTION public.tenant_login_policy(p_tenant_slug text DEFAULT NULL)
RETURNS TABLE (min_length smallint, require_symbol boolean)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  WITH tenant AS (
    SELECT t.id
    FROM public.tenants t
    WHERE p_tenant_slug IS NOT NULL
      AND t.slug = p_tenant_slug
      AND t.suspended_at IS NULL
    UNION ALL
    SELECT a.tenant_id
    FROM public.session_account_tenant() a
    WHERE p_tenant_slug IS NULL
      AND NOT a.tenant_suspended
  )
  SELECT COALESCE(p.password_min_length, 8::smallint),
         COALESCE(p.password_require_symbol, false)
  FROM (SELECT 1) AS one
  LEFT JOIN tenant ON true
  LEFT JOIN public.tenant_login_policies p ON p.tenant_id = tenant.id
  LIMIT 1;
$$;

REVOKE ALL ON FUNCTION public.tenant_login_policy(text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.tenant_login_policy(text) TO prisma_app;

-- ─── 2. Decision 8: a password below the policy ─────────────────────────────
CREATE FUNCTION public.account_require_password_change(p_reason text)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant_id uuid;
  v_user_id   uuid;
BEGIN
  IF p_reason IS DISTINCT FROM 'policy' THEN
    RAISE EXCEPTION 'D68: a session marks its own required change only for the reason policy'
      USING ERRCODE = '22023';
  END IF;

  SELECT a.tenant_id, a.user_id INTO v_tenant_id, v_user_id
  FROM public.session_account_tenant() a
  WHERE NOT a.tenant_suspended;
  IF v_user_id IS NULL THEN
    RETURN false;
  END IF;

  INSERT INTO public.account_security_states AS s
    (user_id, tenant_id, must_change_password, must_change_reason, updated_at)
  VALUES (v_user_id, v_tenant_id, true, p_reason, pg_catalog.now())
  ON CONFLICT (user_id) DO UPDATE
    SET must_change_password = true,
        must_change_reason = EXCLUDED.must_change_reason,
        updated_at = EXCLUDED.updated_at
    WHERE NOT s.must_change_password;
  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.account_require_password_change(text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.account_require_password_change(text) TO prisma_app;

-- ─── 3. The person changed their password ───────────────────────────────────
CREATE FUNCTION public.account_password_change_recorded()
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant_id uuid;
  v_user_id   uuid;
BEGIN
  SELECT a.tenant_id, a.user_id INTO v_tenant_id, v_user_id
  FROM public.session_account_tenant() a
  WHERE NOT a.tenant_suspended;
  IF v_user_id IS NULL THEN
    RETURN false;
  END IF;

  INSERT INTO public.account_security_states AS s
    (user_id, tenant_id, password_changed_at, must_change_password, must_change_reason, updated_at)
  VALUES (v_user_id, v_tenant_id, pg_catalog.now(), false, NULL, pg_catalog.now())
  ON CONFLICT (user_id) DO UPDATE
    SET password_changed_at = EXCLUDED.password_changed_at,
        must_change_password = false,
        must_change_reason = NULL,
        updated_at = EXCLUDED.updated_at;
  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.account_password_change_recorded() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.account_password_change_recorded() TO prisma_app;

-- ─── 4. «Pedir cambio de contraseña a todos» (PR 6b-3 calls it) ─────────────
CREATE FUNCTION public.request_password_change_all()
RETURNS integer
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant_id uuid := public.requesting_tenant_id();
  v_caller    uuid := public.current_app_user_id();
  v_marked    integer;
BEGIN
  IF v_tenant_id IS NULL
     OR v_caller IS NULL
     OR NOT public.requesting_aal2()
     OR NOT public.rbp_has_permission('admin.manage_login_policy', 'edit'::public.rbp_action) THEN
    RAISE EXCEPTION 'D68: asking everyone to change their password needs admin.manage_login_policy (edit) at AAL2'
      USING ERRCODE = '42501';
  END IF;
  -- Read live, not from the claims: a tenant suspended after the token was issued.
  IF EXISTS (SELECT 1 FROM public.tenants t WHERE t.id = v_tenant_id AND t.suspended_at IS NOT NULL) THEN
    RETURN 0;
  END IF;

  WITH accounts AS (
    SELECT u.id, u.tenant_id
    FROM public.users u
    JOIN public.user_tenant_memberships m
      ON m.user_id = u.auth_uid
     AND m.tenant_id = u.tenant_id
     AND m.is_active
    WHERE u.tenant_id = v_tenant_id
      AND u.id <> v_caller
      AND u.deleted_at IS NULL
      AND NOT u.is_anonymized
      AND u.status NOT IN ('INACTIVE', 'TERMINATED')
  ), marked AS (
    INSERT INTO public.account_security_states AS s
      (user_id, tenant_id, must_change_password, must_change_reason, updated_at)
    SELECT a.id, a.tenant_id, true, 'requested', pg_catalog.now()
    FROM accounts a
    ORDER BY a.id -- one order of row locks for two calls at once
    ON CONFLICT (user_id) DO UPDATE
      SET must_change_password = true,
          must_change_reason = 'requested',
          updated_at = EXCLUDED.updated_at
      WHERE NOT s.must_change_password
    RETURNING 1
  )
  SELECT count(*)::integer INTO v_marked FROM marked;
  RETURN v_marked;
END;
$$;

REVOKE ALL ON FUNCTION public.request_password_change_all() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.request_password_change_all() TO prisma_app;

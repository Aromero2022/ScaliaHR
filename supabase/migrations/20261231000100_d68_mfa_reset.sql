-- D68 — Phase 11 PR 6e-3: HR resets a person's MFA (item 7d, the user's
-- decisions of 2026-12-15 and 2026-12-16).
--
-- HR removes a person's factors in «Cuentas de usuario» so they enroll a new
-- one, as Reset MFA in SuccessFactors. The factors and the sessions go in SQL,
-- as postgres, through a SECURITY DEFINER function: no service_role, no admin
-- API of Auth (this departs from D68's «through the admin API», amended in
-- ARCHITECTURE.md). The person's next sign-in has no verified factor, so the
-- middleware sends them to enroll one when their role or the tenant asks for
-- MFA (6b-1, 6b-3).
--
-- 1. account_security_states gains three instants:
--    - mfa_factors_reset_at: HR's last reset of the factors;
--    - mfa_reset_notice_at: the on-screen notice still to show (a person
--      without a real address; it lasts 30 days);
--    - password_reset_at: a password set in a session begun by a recovery
--      link, stamped by 6b-1's trigger (item 2), whatever path set it: the
--      app's change step (which also writes PASSWORD_RESET_COMPLETED) or a
--      direct call to Auth from that session (which writes nothing else).
-- 2. record_password_change (6b-1's trigger) also stamps password_reset_at
--    when the account has a session begun by a recovery link in which no
--    password was set yet. It still never raises.
-- 3. The 24 h rule, both ways (decisions 1 and 2 of 2026-12-16), except when
--    the actor is an Owner (login_lockout_is_owner), in reset_window_conflict:
--    - a reset of the factors is refused (reset.recent_password_reset) after,
--      in the last 24 h: 6e-1's temporary password actually set (its audit
--      entry with outcome 'set'); an HR link (6e-2) that did not fail, from
--      the later of its request and its token; a self-service reset completed
--      (PASSWORD_RESET_COMPLETED, or password_reset_at);
--    - 6e-1's temporary password and 6e-2's link are refused
--      (reset.recent_mfa_reset) in the 24 h after a reset of the factors.
--    The audit entries of the temporary password that did not end in 'set'
--    (refused, unknown, not_recorded) do not count: nobody was shown a password.
-- 4. reset_access_check takes a third method, 'mfa': the same checks of who
--    may reset whom, then reset.no_factors (no verified factor), then, with the
--    person's state row locked, reset.in_progress while 6e-1's temporary
--    password is between its two steps (decision 6: for everyone, an Owner
--    included), then the 24 h rule. Locking the state row first means a
--    password change Auth is committing (its trigger writes that row) is seen.
-- 5. mfa_factors_reset (prisma_app): the check, the notice, the challenges,
--    the factors (their recovery codes go by cascade), the sessions (their
--    refresh tokens and amr claims go by cascade) and MFA_FACTORS_RESET, in one
--    transaction. The audit entry holds counts only: no factor id, type, name,
--    secret or phone. Lock order: the person's users row (the check), the state
--    row, the challenges, the factors, the sessions; never auth.users.
-- 6. account_mfa_reset_notice_take (prisma_app): the session's own pending
--    notice, taken once (decision 7: seen when the sign-in hands it over).
-- 7. Self-service (decision 5): password_reset_account, 6d-2's one rule of who
--    may get a link, leaves out an account in the 24 h after a reset of its
--    factors, so no email goes and the screen answers as always. The access
--    token hook refuses a recovery in those 24 h (rule 1b), so a link sent
--    before the reset is of no use, save while HR's own link is open.
--
-- A refusal is P0001 with a message the Server Action translates. The missing
-- key, AAL1, another tenant's person or an unknown id are 42501, one message.

-- ─── 1. Three instants on the person's state ─────────────────────────────────
-- The table stays definer-only: its functions write it, service_role reads it (the proof below).
ALTER TABLE public.account_security_states
  -- HR's last reset of the factors (the 24 h rule both ways, rule 1b of the hook, self-service).
  ADD COLUMN mfa_factors_reset_at timestamptz,
  -- The on-screen notice still to show a person without a real address; taken once, valid 30 days.
  ADD COLUMN mfa_reset_notice_at timestamptz,
  -- A password set in a session begun by a recovery link (the trigger of item 2).
  ADD COLUMN password_reset_at timestamptz;

-- ─── 2. 6b-1's trigger also tells a reset by link ────────────────────────────
-- As 20261223000200, and a change made while the account has a session begun
-- by a recovery link (amr otp or recovery, as 6d-2 reads it) in which no
-- password was set yet also stamps password_reset_at. Still never raises.
CREATE OR REPLACE FUNCTION public.record_password_change()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_reset boolean;
BEGIN
  BEGIN
    SELECT EXISTS (
      SELECT 1
      FROM auth.sessions se
      WHERE se.user_id = NEW.id
        AND EXISTS (SELECT 1 FROM auth.mfa_amr_claims c
                    WHERE c.session_id = se.id AND c.authentication_method IN ('otp', 'recovery'))
        AND NOT EXISTS (SELECT 1
                        FROM public.users u
                        JOIN public.account_security_states s ON s.user_id = u.id
                        WHERE u.auth_uid = NEW.id AND s.password_changed_at >= se.created_at))
    INTO v_reset;

    INSERT INTO public.account_security_states AS s (user_id, tenant_id, password_changed_at, password_reset_at, updated_at)
    SELECT u.id, u.tenant_id, pg_catalog.now(), CASE WHEN v_reset THEN pg_catalog.now() END, pg_catalog.now()
    FROM public.users u
    WHERE u.auth_uid = NEW.id
    ON CONFLICT (user_id) DO UPDATE
      SET password_changed_at = EXCLUDED.password_changed_at,
          password_reset_at = COALESCE(EXCLUDED.password_reset_at, s.password_reset_at),
          updated_at = EXCLUDED.updated_at;
  EXCEPTION WHEN OTHERS THEN
    -- The account id and the error (SQLSTATE and message): never the hash or
    -- any other column of auth.users. The row written holds ids and instants,
    -- and the message leaves out the DETAIL that would quote it.
    RAISE WARNING 'D68: password change of % not recorded (SQLSTATE %: %)', NEW.id, SQLSTATE, SQLERRM;
  END;
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.record_password_change() FROM PUBLIC, anon, authenticated, service_role, prisma_app;

-- ─── 3. The 24 h rule (internal) ─────────────────────────────────────────────
-- Whether the method would follow, within 24 h, a reset of the other kind of
-- this person. Read by reset_access_check after it locked the person's rows;
-- the Owner's exception is the caller's. 'mfa' reads four sources:
-- - the temporary password actually set (6e-1's entry, outcome 'set');
-- - an HR link that did not fail, from the later of its request and its token
--   (GREATEST skips a token not made yet);
-- - PASSWORD_RESET_COMPLETED, written with the person's own claims (6d-2);
-- - password_reset_at (item 2), which also sees a password set from a
--   recovery session without the app.
-- The temporary password and the link read mfa_factors_reset_at.
CREATE FUNCTION public.reset_window_conflict(p_tenant_id uuid, p_user_id uuid, p_method text)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT CASE WHEN p_method = 'mfa' THEN
    EXISTS (
      SELECT 1 FROM public.audit_logs l
      WHERE l.entity = 'user' AND l.entity_id = p_user_id::text AND l.tenant_id = p_tenant_id
        AND l.action = 'USER_PASSWORD_RESET'
        AND l.diff ->> 'method' = 'temporary_password' AND l.diff ->> 'outcome' = 'set'
        AND l.created_at > pg_catalog.now() - interval '24 hours')
    OR EXISTS (
      SELECT 1 FROM public.account_reset_links r
      WHERE r.tenant_id = p_tenant_id AND r.user_id = p_user_id AND r.status <> 'failed'
        AND GREATEST(r.requested_at, r.token_at) > pg_catalog.now() - interval '24 hours')
    OR EXISTS (
      SELECT 1 FROM public.audit_logs l
      WHERE l.tenant_id = p_tenant_id AND l.user_id = p_user_id AND l.action = 'PASSWORD_RESET_COMPLETED'
        AND l.created_at > pg_catalog.now() - interval '24 hours')
    OR EXISTS (
      SELECT 1 FROM public.account_security_states s
      WHERE s.tenant_id = p_tenant_id AND s.user_id = p_user_id
        AND s.password_reset_at > pg_catalog.now() - interval '24 hours')
  ELSE
    EXISTS (
      SELECT 1 FROM public.account_security_states s
      WHERE s.tenant_id = p_tenant_id AND s.user_id = p_user_id
        AND s.mfa_factors_reset_at > pg_catalog.now() - interval '24 hours')
  END;
$$;

REVOKE ALL ON FUNCTION public.reset_window_conflict(uuid, uuid, text) FROM PUBLIC, anon, authenticated, service_role, prisma_app;

-- ─── 4. Who may reset whom, three methods (redefined) ───────────────────────
-- As 20261230000100, with the method 'mfa' and the 24 h rule for all three.
-- The checks of who may reset whom are unchanged and run first, in the same
-- order, so the codes of 6e-1 and 6e-2 are the same as before for every case
-- they had.
CREATE OR REPLACE FUNCTION public.reset_access_check(p_user_id uuid, p_method text)
RETURNS uuid
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant_id uuid := public.requesting_tenant_id();
  v_actor_id uuid := public.current_app_user_id();
  v_auth_uid uuid;
  v_active boolean;
  v_email text;
  v_sso boolean;
  v_identifier text;
  v_pending timestamptz;
BEGIN
  IF p_method IS NULL OR p_method NOT IN ('temporary_password', 'link', 'mfa') THEN
    RAISE EXCEPTION 'D68: unknown reset method' USING ERRCODE = '22023';
  END IF;

  -- Another tenant's person, or none, is refused as a missing key is: the answer tells nothing of other tenants.
  IF v_tenant_id IS NULL
     OR v_actor_id IS NULL
     OR NOT public.requesting_aal2()
     OR NOT public.rbp_has_permission('admin.reset_user_access', 'edit'::public.rbp_action)
     OR NOT EXISTS (SELECT 1 FROM public.tenants t WHERE t.id = v_tenant_id AND t.suspended_at IS NULL)
     OR NOT EXISTS (SELECT 1 FROM public.users u WHERE u.tenant_id = v_tenant_id AND u.id = p_user_id) THEN
    RAISE EXCEPTION 'D68: a reset by HR needs admin.reset_user_access (edit) at AAL2, in its tenant'
      USING ERRCODE = '42501';
  END IF;

  -- A lock held too long fails the request (55P03) instead of holding it. It holds for the rest of the
  -- caller's transaction, its writes and its audit entry included: none of them waits on a lock for long.
  PERFORM pg_catalog.set_config('lock_timeout', '5s', true);
  PERFORM pg_catalog.pg_advisory_xact_lock_shared(6301, pg_catalog.hashtext(v_tenant_id::text));
  SELECT u.auth_uid,
         u.deleted_at IS NULL AND NOT u.is_anonymized AND u.status NOT IN ('INACTIVE', 'TERMINATED')
           AND EXISTS (SELECT 1 FROM public.user_tenant_memberships m
                       WHERE m.user_id = u.auth_uid AND m.tenant_id = u.tenant_id AND m.is_active)
  INTO v_auth_uid, v_active
  FROM public.users u
  WHERE u.tenant_id = v_tenant_id AND u.id = p_user_id
  -- NO KEY UPDATE: it serializes two checks of one person, and leaves the KEY SHARE that a foreign key's
  -- check takes (a failed sign-in's row in account_login_failures, a request's row) free.
  FOR NO KEY UPDATE;

  IF p_user_id = v_actor_id THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'reset.self';
  END IF;

  -- Inside a population of a live grant that gives the actor the key (edit), as can() reads it.
  IF NOT EXISTS (
    SELECT 1
    FROM public.group_members gm
    JOIN public.permission_groups pg
      ON pg.tenant_id = gm.tenant_id AND pg.id = gm.group_id AND pg.deleted_at IS NULL
    JOIN public.role_grants rg
      ON rg.tenant_id = gm.tenant_id AND rg.granted_group_id = gm.group_id AND rg.deleted_at IS NULL
    JOIN public.permission_roles pr
      ON pr.tenant_id = rg.tenant_id AND pr.id = rg.role_id AND pr.deleted_at IS NULL
    JOIN public.role_permissions rp
      ON rp.tenant_id = rg.tenant_id AND rp.role_id = rg.role_id AND rp.deleted_at IS NULL
    WHERE gm.tenant_id = v_tenant_id AND gm.user_id = v_actor_id AND gm.deleted_at IS NULL
      AND rp.permission_key = 'admin.reset_user_access' AND rp.action = 'edit'::public.rbp_action
      AND (rg.target_population = 'all'
           OR public.rbp_target_in_population(v_tenant_id, v_actor_id, p_user_id,
                                              rg.target_population::text, rg.target_group_id))
  ) THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'reset.outside_population';
  END IF;

  IF NOT v_active THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'reset.person_inactive';
  END IF;

  IF v_auth_uid IS NOT NULL THEN
    SELECT au.email, au.is_sso_user
    INTO v_email, v_sso
    FROM auth.users au
    WHERE au.id = v_auth_uid AND au.deleted_at IS NULL;
  END IF;
  IF v_email IS NULL OR COALESCE(v_sso, false) THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'reset.no_account';
  END IF;

  IF public.rbp_holds_admin_permission(v_tenant_id, p_user_id) THEN
    -- One HR administrator never takes over another, or an Owner's account.
    IF NOT public.login_lockout_is_owner(v_tenant_id, v_actor_id) THEN
      RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'reset.owner_only';
    END IF;
  ELSIF EXISTS (
    -- Each sensitive permission the person holds, the actor holds for at least the same population (edit covers
    -- view), save the exemptions.
    SELECT 1
    FROM public.group_members gm
    JOIN public.permission_groups pg
      ON pg.tenant_id = gm.tenant_id AND pg.id = gm.group_id AND pg.deleted_at IS NULL
    JOIN public.role_grants rg
      ON rg.tenant_id = gm.tenant_id AND rg.granted_group_id = gm.group_id AND rg.deleted_at IS NULL
    JOIN public.permission_roles pr
      ON pr.tenant_id = rg.tenant_id AND pr.id = rg.role_id AND pr.deleted_at IS NULL
    JOIN public.role_permissions rp
      ON rp.tenant_id = rg.tenant_id AND rp.role_id = rg.role_id AND rp.deleted_at IS NULL
    JOIN public.rbp_permission_catalog c
      ON c.key = rp.permission_key AND c.action = rp.action AND c.sensitive
    WHERE gm.tenant_id = v_tenant_id AND gm.user_id = p_user_id AND gm.deleted_at IS NULL
      AND rp.permission_key <> ALL (public.temporary_password_exempt_keys())
      AND NOT public.rbp_person_holds(v_tenant_id, v_actor_id, rp.permission_key, rp.action, rp.field_key,
                                      rg.target_population::text)
      AND NOT (rp.action = 'view'::public.rbp_action
               AND public.rbp_person_holds(v_tenant_id, v_actor_id, rp.permission_key, 'edit'::public.rbp_action,
                                           rp.field_key, rg.target_population::text))
  ) THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'reset.sensitive_key';
  END IF;

  IF p_method = 'mfa' THEN
    -- Nothing to reset: no verified factor (an unverified one alone is an enrollment never finished).
    IF NOT EXISTS (
      SELECT 1 FROM auth.mfa_factors f
      WHERE f.user_id = v_auth_uid AND f.status = 'verified'::auth.factor_status
    ) THEN
      RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'reset.no_factors';
    END IF;

    -- The person's state row, locked before the 24 h rule reads it: a password change Auth is committing
    -- (6b-1's trigger writes this row) is waited for and then seen.
    INSERT INTO public.account_security_states (user_id, tenant_id, updated_at)
    VALUES (p_user_id, v_tenant_id, pg_catalog.now())
    ON CONFLICT (user_id) DO NOTHING;
    SELECT s.temporary_password_pending_at INTO v_pending
    FROM public.account_security_states s
    WHERE s.user_id = p_user_id AND s.tenant_id = v_tenant_id
    FOR UPDATE;

    -- 6e-1's temporary password between its two steps (Auth may already have changed it): for everyone,
    -- an Owner included (the user's decision of 2026-12-16), so a password never stays changed unrecorded.
    IF v_pending >= pg_catalog.now() - interval '2 minutes' THEN
      RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'reset.in_progress';
    END IF;
  ELSIF p_method = 'link' THEN
    -- The same test as reset_link_account: a reserved address gets 6e-1's temporary password instead.
    IF v_email LIKE '%@accounts.invalid' THEN
      RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'reset.reserved_address';
    END IF;
  ELSE
    -- The temporary password (6e-1): a real address gets HR's link.
    IF v_email NOT LIKE '%@accounts.invalid' THEN
      RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'reset.real_email';
    END IF;

    -- A reserved address signs in by employee number (6c: 'employee_id' or 'both'); with the email alone the
    -- password is of no use.
    SELECT p.login_identifier INTO v_identifier
    FROM public.tenant_login_policies p
    WHERE p.tenant_id = v_tenant_id;
    IF COALESCE(v_identifier, 'email') NOT IN ('employee_id', 'both') THEN
      RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'reset.number_sign_in_off';
    END IF;
  END IF;

  -- D68 (6e-3): never the password and the factors of one account within 24 h, save by an Owner (the actor).
  -- Read after the person's rows are locked, in a new statement: a reset of the other kind that committed
  -- meanwhile is seen.
  IF public.reset_window_conflict(v_tenant_id, p_user_id, p_method)
     AND NOT public.login_lockout_is_owner(v_tenant_id, v_actor_id) THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001',
      MESSAGE = CASE WHEN p_method = 'mfa' THEN 'reset.recent_password_reset' ELSE 'reset.recent_mfa_reset' END;
  END IF;

  RETURN v_auth_uid;
END;
$$;

REVOKE ALL ON FUNCTION public.reset_access_check(uuid, text) FROM PUBLIC, anon, authenticated, service_role, prisma_app;

-- 6e-1's callers keep their function; restated so this file alone says who may call each.
REVOKE ALL ON FUNCTION public.temporary_password_check(uuid) FROM PUBLIC, anon, authenticated, service_role, prisma_app;

-- ─── 5. HR's reset of the factors (the web) ─────────────────────────────────
-- The checks, then, in this order: the notice, the challenges, the factors
-- (their recovery code sets and codes go by cascade), the sessions (their
-- refresh tokens and amr claims go by cascade) and the audit entry, in one
-- transaction. The challenge before its factor and the factor before the
-- session is the order of Auth's own verification. The person's address is
-- returned only when it is real, for the person's email; it never reaches the
-- audit entry or the answer to HR.
CREATE FUNCTION public.mfa_factors_reset(p_user_id uuid, p_ip inet, p_user_agent text)
RETURNS TABLE (
  factors_removed integer,
  sessions_ended integer,
  person_name text,
  employee_id text,
  actor_name text,
  owner_emails text[],
  person_email text
)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_auth_uid uuid;
  v_tenant_id uuid;
  v_actor_id uuid;
  v_email text;
  v_reserved boolean;
  v_factors integer;
  v_verified integer;
  v_sessions integer;
BEGIN
  v_auth_uid := public.reset_access_check(p_user_id, 'mfa');
  v_tenant_id := public.requesting_tenant_id();
  v_actor_id := public.current_app_user_id();

  SELECT au.email INTO v_email FROM auth.users au WHERE au.id = v_auth_uid;
  v_reserved := v_email LIKE '%@accounts.invalid';

  -- The row the check locked. A person without a real address learns of it at their next sign-in.
  UPDATE public.account_security_states
     SET mfa_factors_reset_at = pg_catalog.now(),
         mfa_reset_notice_at = CASE WHEN v_reserved THEN pg_catalog.now() ELSE mfa_reset_notice_at END,
         updated_at = pg_catalog.now()
   WHERE tenant_id = v_tenant_id AND user_id = p_user_id;

  DELETE FROM auth.mfa_challenges c
   USING auth.mfa_factors f
   WHERE c.factor_id = f.id AND f.user_id = v_auth_uid;
  -- Every factor, verified or not: an enrollment left half done goes too. The person may have removed their
  -- last verified factor since the check read it: then there was nothing to reset, and all of it is undone.
  WITH removed AS (
    DELETE FROM auth.mfa_factors f WHERE f.user_id = v_auth_uid RETURNING f.status
  )
  SELECT pg_catalog.count(*)::integer,
         pg_catalog.count(*) FILTER (WHERE r.status = 'verified'::auth.factor_status)::integer
    INTO v_factors, v_verified
  FROM removed r;
  IF v_verified = 0 THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'reset.no_factors';
  END IF;
  DELETE FROM auth.sessions s WHERE s.user_id = v_auth_uid;
  GET DIAGNOSTICS v_sessions = ROW_COUNT;

  -- The tenant and the actor come from the session's claims (write_audit_log). Counts only: no factor id,
  -- type, name, secret or phone, and no address.
  PERFORM public.write_audit_log(NULL, NULL, 'MFA_FACTORS_RESET', 'user', p_user_id::text,
    pg_catalog.jsonb_build_object('factors', v_factors, 'sessions', v_sessions,
                                  'person_notice', CASE WHEN v_reserved THEN 'sign_in' ELSE 'email' END),
    p_ip, p_user_agent);

  RETURN QUERY
  SELECT v_factors, v_sessions,
         pg_catalog.concat_ws(' ', p.first_name, p.last_name), p.employee_id,
         pg_catalog.concat_ws(' ', a.first_name, a.last_name),
         public.temporary_password_owner_emails(v_tenant_id),
         CASE WHEN v_reserved THEN NULL ELSE v_email END
  FROM public.users p
  JOIN public.users a ON a.tenant_id = p.tenant_id AND a.id = v_actor_id
  WHERE p.tenant_id = v_tenant_id AND p.id = p_user_id;
END;
$$;

REVOKE ALL ON FUNCTION public.mfa_factors_reset(uuid, inet, text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.mfa_factors_reset(uuid, inet, text) TO prisma_app;

-- ─── 6. The on-screen notice, taken at sign-in ───────────────────────────────
-- The session's own account only (session_account_tenant, from the verified
-- claims' sub: the sign-in calls it before any tenant is in the token). Taken
-- once: cleared whatever its age, returned only when under 30 days old. A
-- suspended tenant's person gets nothing, and the notice stays.
CREATE FUNCTION public.account_mfa_reset_notice_take()
RETURNS timestamptz
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant_id uuid;
  v_user_id uuid;
  v_at timestamptz;
BEGIN
  SELECT a.tenant_id, a.user_id INTO v_tenant_id, v_user_id
  FROM public.session_account_tenant() a
  WHERE NOT a.tenant_suspended;
  IF v_user_id IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT s.mfa_reset_notice_at INTO v_at
  FROM public.account_security_states s
  WHERE s.tenant_id = v_tenant_id AND s.user_id = v_user_id AND s.mfa_reset_notice_at IS NOT NULL
  FOR UPDATE;
  IF v_at IS NULL THEN
    RETURN NULL;
  END IF;

  UPDATE public.account_security_states
     SET mfa_reset_notice_at = NULL, updated_at = pg_catalog.now()
   WHERE tenant_id = v_tenant_id AND user_id = v_user_id;

  IF v_at > pg_catalog.now() - interval '30 days' THEN
    RETURN v_at;
  END IF;
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.account_mfa_reset_notice_take() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.account_mfa_reset_notice_take() TO prisma_app;

-- ─── 7. Self-service waits 24 h after a reset of the factors (redefined) ────
-- As 20261230000100, and not in the 24 h after HR reset the account's factors
-- (the user's decision of 2026-12-16, for every actor of that reset). This is
-- 6d-2's one rule: the lookup, the worker's marker and the Send Email Hook all
-- read it, so no link is sent and the screen answers as for any other account.
CREATE OR REPLACE FUNCTION public.password_reset_account(p_auth_uid uuid)
RETURNS TABLE (user_id uuid, tenant_id uuid, email text, tenant_slug text)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT a.user_id, a.tenant_id, a.email, a.tenant_slug
  FROM public.reset_link_account(p_auth_uid) a
  JOIN public.tenant_login_policies p
    ON p.tenant_id = a.tenant_id
   AND p.self_service_reset_enabled
  WHERE NOT EXISTS (
    SELECT 1 FROM public.account_security_states s
    WHERE s.user_id = a.user_id AND s.tenant_id = a.tenant_id
      AND s.mfa_factors_reset_at > pg_catalog.now() - interval '24 hours');
$$;

REVOKE ALL ON FUNCTION public.password_reset_account(uuid) FROM PUBLIC, anon, authenticated, service_role, prisma_app;

-- ─── 8. The access token hook (redefined) ────────────────────────────────────
-- As 20261228000100, with rule 1b.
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

    -- Rule 1b (D68, 6e-3): no recovery in the 24 h after HR reset the factors, save while an HR link
    -- (6e-2) is open: within those 24 h only an Owner can send one, and only an Owner can reset the factors
    -- while one is open. The reset ends the recovery session a link had already opened; the link itself
    -- still works until it expires. A self-service link sent before the reset is refused here;
    -- password_reset_account sends no new one.
    IF v_recovery
       AND v_state.mfa_factors_reset_at > now() - interval '24 hours'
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
  -- account_security_states keeps its grants: service_role reads it, no app role touches it.
  SELECT string_agg(DISTINCT r.role || ' ' || p.priv, '; ')
  INTO v_problem
  FROM (VALUES ('anon'), ('authenticated'), ('service_role'), ('prisma_app'), ('supabase_auth_admin'),
               ('worker_app'), ('email_enqueuer')) AS r (role)
  CROSS JOIN (VALUES ('SELECT'), ('INSERT'), ('UPDATE'), ('DELETE')) AS p (priv)
  WHERE NOT (r.role = 'service_role' AND p.priv = 'SELECT')
    AND (has_table_privilege(r.role, 'public.account_security_states', p.priv)
         OR (p.priv <> 'DELETE' AND has_any_column_privilege(r.role, 'public.account_security_states', p.priv)));
  IF v_problem IS NOT NULL THEN
    RAISE EXCEPTION 'D68 (6e-3): unexpected privileges on account_security_states: %', v_problem;
  END IF;

  SELECT count(*)::integer INTO v_count
  FROM pg_catalog.pg_proc p
  WHERE p.pronamespace = 'public'::regnamespace
    AND p.proname IN ('record_password_change', 'reset_window_conflict', 'reset_access_check',
                      'temporary_password_check', 'mfa_factors_reset', 'account_mfa_reset_notice_take',
                      'password_reset_account', 'custom_access_token_hook');
  IF v_count <> 8 THEN
    RAISE EXCEPTION 'D68 (6e-3): % functions named as those of the reset of the factors, not 8', v_count;
  END IF;

  -- Each one: SECURITY DEFINER, owned by postgres, empty search_path, and executable by its one role (the
  -- internal ones by nobody).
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
                 AND r.role IS DISTINCT FROM e.role
             ) THEN 'executable by another role'
             WHEN e.role IS NOT NULL AND NOT has_function_privilege(e.role, p.oid, 'EXECUTE')
               THEN 'not executable by ' || e.role
           END AS problem
    FROM pg_catalog.pg_proc p
    JOIN (VALUES ('record_password_change', NULL), ('reset_window_conflict', NULL), ('reset_access_check', NULL),
                 ('temporary_password_check', NULL), ('password_reset_account', NULL),
                 ('mfa_factors_reset', 'prisma_app'), ('account_mfa_reset_notice_take', 'prisma_app'),
                 ('custom_access_token_hook', 'supabase_auth_admin')) AS e (proname, role)
      ON e.proname = p.proname
    WHERE p.pronamespace = 'public'::regnamespace
  ) f
  WHERE f.problem IS NOT NULL;
  IF v_problem IS NOT NULL THEN
    RAISE EXCEPTION 'D68 (6e-3): functions of the reset of the factors: %', v_problem;
  END IF;

  -- 6b-1's trigger still fires on a change of the hash.
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_trigger t
    WHERE t.tgrelid = 'auth.users'::regclass AND t.tgname = 'record_password_change' AND t.tgenabled = 'O'
      AND t.tgfoid = 'public.record_password_change()'::regprocedure
  ) THEN
    RAISE EXCEPTION 'D68 (6e-3): the trigger record_password_change on auth.users is missing or disabled';
  END IF;

  -- The reset deletes in auth as postgres, without service_role.
  IF NOT has_table_privilege('postgres', 'auth.mfa_challenges', 'DELETE')
     OR NOT has_table_privilege('postgres', 'auth.mfa_factors', 'DELETE')
     OR NOT has_table_privilege('postgres', 'auth.sessions', 'DELETE') THEN
    RAISE EXCEPTION 'D68 (6e-3): postgres cannot delete challenges, factors or sessions in auth';
  END IF;

  -- What hangs from a factor or a session goes with it: every foreign key to them cascades.
  SELECT string_agg(c.conrelid::regclass::text || '.' || c.conname, ', ')
  INTO v_problem
  FROM pg_catalog.pg_constraint c
  WHERE c.contype = 'f'
    AND c.confrelid IN ('auth.mfa_factors'::regclass, 'auth.sessions'::regclass)
    AND c.confdeltype <> 'c';
  IF v_problem IS NOT NULL THEN
    RAISE EXCEPTION 'D68 (6e-3): foreign keys to auth.mfa_factors or auth.sessions that do not cascade: %', v_problem;
  END IF;
END;
$$;

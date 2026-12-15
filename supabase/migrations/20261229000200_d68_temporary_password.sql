-- D68 (Phase 11 PR 6e-1, item 7d; decisions 14 and 15 with the user's
-- decisions of 2026-12-15): HR sets a temporary password for an account
-- without a real address (a reserved `<uuid>@accounts.invalid`, item 6).
--
-- The web makes the password and sets it with Auth's admin API, one call
-- (lib/auth/auth-admin.ts). These functions decide who may do it and record
-- it, in two short transactions around that call, so no transaction stays
-- open while Auth answers:
--
--   1. temporary_password_prepare (prisma_app): the checks, under the
--      tenant's RBP lock (6301, shared) and the person's row locked; then a
--      pending mark (when, by whom) on account_security_states, refused
--      while another attempt's mark is under two minutes old
--      (reset.in_progress). Committed before the call.
--   2. Auth's admin PUT sets the password. Auth's own update fires
--      record_password_change (20261223000200), which stamps
--      password_changed_at, and ends the person's sessions (measured on the
--      pinned Auth, v2.199). The mark already wrote the row, so the trigger
--      takes the ON CONFLICT path and waits on nothing of ours.
--   3. temporary_password_set (prisma_app): the checks again under the same
--      locks, then the proof that Auth changed the password after the mark
--      (password_changed_at > the mark, by the same actor, within two
--      minutes; any change of the password in that window counts, the
--      person's own included, which is accepted: it makes no access), then
--      the audit entry USER_PASSWORD_RESET and the required
--      change (reason 'reset', 24 h), the lock cleared, HR's link marks
--      cleared (D68 7d, «How», step 3).
--   temporary_password_abandon (prisma_app): when Auth refused, its answer
--      is unknown or step 3 failed, the outcome is audited and the mark
--      cleared, while this actor's mark is under two minutes old; otherwise
--      it writes nothing and answers false (the web reports it). Never a
--      password in any of them.
--
-- One transaction would deadlock: Auth's UPDATE waits on the person's rows
-- that the transaction holds while it waits on Auth (architect review,
-- 2026-12-15). Two transactions also let an unknown answer be proved
-- afterwards. Every function here takes the failures' rows before the state
-- row, as record_login_failure and unlock_account do, and locks the person's
-- users row FOR NO KEY UPDATE, so a failed sign-in meanwhile waits and never
-- deadlocks (database review, 2026-12-15).
--
-- The first change after the reset: account_password_change_recorded
-- (20261224000100) is redefined to write PASSWORD_CHANGED_AFTER_RESET,
-- linked to the reset's entry, and to name the Owners to notify (D68 7d,
-- «How»: the first change after it is recorded and the Owners notified).
-- account_temporary_password_notice tells the person, on the change screen,
-- that HR set it and when it expires.
--
-- Who may be reset (decision 15, with the user's decisions of 2026-12-15):
-- an active person of the actor's tenant, never the actor, inside a
-- population of the actor's grant of admin.reset_user_access (edit). An
-- account with an administrator-category permission only by an Owner (the
-- three keys of RBP safeguard 3). Any other account only by an actor who
-- holds each sensitive permission of the person's, for at least the same
-- population (D63's G2), except the exemptions below. Only a reserved
-- address (6e-2 sends the link to a real one), and only in a tenant that
-- signs in by employee number, or the person could not use it. The hook
-- (rule 2, unchanged) refuses the temporary password after 24 h.
--
-- A refusal is P0001 with a message the Server Action translates:
-- reset.self, reset.outside_population, reset.person_inactive,
-- reset.no_account, reset.owner_only, reset.sensitive_key, reset.real_email,
-- reset.number_sign_in_off, reset.in_progress, reset.not_set. The missing key, AAL1, another
-- tenant's person or an unknown id are 42501, one message for all.

-- ─── 1. The pending mark and the reset's entry ───────────────────────────────
ALTER TABLE public.account_security_states
  -- When and by whom step 1 prepared a temporary password (cleared by step 3 or abandon).
  ADD COLUMN temporary_password_pending_at timestamptz,
  ADD COLUMN temporary_password_pending_by uuid,
  -- The USER_PASSWORD_RESET entry of the temporary password in force, for PASSWORD_CHANGED_AFTER_RESET.
  ADD COLUMN temporary_password_audit_id uuid,
  ADD CONSTRAINT account_security_states_temporary_pending
    CHECK ((temporary_password_pending_at IS NULL) = (temporary_password_pending_by IS NULL));

-- ─── 2. The sensitive permissions an actor need not hold ─────────────────────
-- Decision 15 exempted pmgm.view_team_feedback so HR could reset a manager.
-- The seed's Manager role also holds four sensitive team keys that Owner and
-- HR Administrator do not; the user exempted them too (2026-12-15). The cost,
-- in D47: whoever takes over a manager's account acts as that manager over
-- their reports. USER_PASSWORD_RESET, PASSWORD_CHANGED_AFTER_RESET and the
-- Owners' emails are the traces.
CREATE FUNCTION public.temporary_password_exempt_keys()
RETURNS text[]
LANGUAGE sql
IMMUTABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT ARRAY['pmgm.view_team_feedback', 'ec.view_team_profiles', 'pmgm.manage_team_goals',
               'sdm.nominate_successors', 'tih.manager_assessment']::text[];
$$;

REVOKE ALL ON FUNCTION public.temporary_password_exempt_keys() FROM PUBLIC, anon, authenticated, service_role, prisma_app;

-- ─── 3. The checks (internal) ────────────────────────────────────────────────
-- Raises or returns the person's auth_uid. Takes the tenant's RBP lock
-- (shared: RBP writes take it exclusively) and locks the person's users row,
-- for the rest of the caller's transaction (D68 7d: a change of roles in
-- between cannot slip through). Reads auth.users and tenants without locking
-- them.
CREATE FUNCTION public.temporary_password_check(p_user_id uuid)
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
BEGIN
  -- Another tenant's person, or none, is refused as a missing key is: the answer tells nothing of other tenants.
  IF v_tenant_id IS NULL
     OR v_actor_id IS NULL
     OR NOT public.requesting_aal2()
     OR NOT public.rbp_has_permission('admin.reset_user_access', 'edit'::public.rbp_action)
     OR NOT EXISTS (SELECT 1 FROM public.tenants t WHERE t.id = v_tenant_id AND t.suspended_at IS NULL)
     OR NOT EXISTS (SELECT 1 FROM public.users u WHERE u.tenant_id = v_tenant_id AND u.id = p_user_id) THEN
    RAISE EXCEPTION 'D68: a temporary password needs admin.reset_user_access (edit) at AAL2, in its tenant'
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
  -- check takes (a failed sign-in's row in account_login_failures) free, so neither waits on the other.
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

  -- The same test as 6d-2's password_reset_account (20261228000100): a real address gets HR's link (6e-2).
  IF v_email NOT LIKE '%@accounts.invalid' THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'reset.real_email';
  END IF;

  -- A reserved address signs in only by employee number (6c); with the email alone the password is of no use.
  SELECT p.login_identifier INTO v_identifier
  FROM public.tenant_login_policies p
  WHERE p.tenant_id = v_tenant_id;
  IF COALESCE(v_identifier, 'email') NOT IN ('employee_id', 'both') THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'reset.number_sign_in_off';
  END IF;

  RETURN v_auth_uid;
END;
$$;

REVOKE ALL ON FUNCTION public.temporary_password_check(uuid) FROM PUBLIC, anon, authenticated, service_role, prisma_app;

-- ─── 4. The Owners to notify (internal) ──────────────────────────────────────
-- The real addresses of the tenant's active Owners (safeguard 3's three keys);
-- a reserved address receives nothing. The holders of admin.manage_tenant
-- (edit) first, so the full test runs on a few people.
CREATE FUNCTION public.temporary_password_owner_emails(p_tenant_id uuid)
RETURNS text[]
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT COALESCE(array_agg(DISTINCT au.email ORDER BY au.email), '{}'::text[])
  FROM public.users u
  JOIN auth.users au ON au.id = u.auth_uid AND au.deleted_at IS NULL
  JOIN public.user_tenant_memberships m
    ON m.user_id = u.auth_uid AND m.tenant_id = u.tenant_id AND m.is_active
  WHERE u.tenant_id = p_tenant_id
    AND u.deleted_at IS NULL
    AND NOT u.is_anonymized
    AND u.status NOT IN ('INACTIVE', 'TERMINATED')
    AND au.email IS NOT NULL
    AND au.email NOT LIKE '%@accounts.invalid'
    AND u.id IN (
      SELECT gm.user_id
      FROM public.group_members gm
      JOIN public.role_grants rg
        ON rg.tenant_id = gm.tenant_id AND rg.granted_group_id = gm.group_id AND rg.deleted_at IS NULL
      JOIN public.role_permissions rp
        ON rp.tenant_id = rg.tenant_id AND rp.role_id = rg.role_id AND rp.deleted_at IS NULL
      WHERE gm.tenant_id = p_tenant_id AND gm.deleted_at IS NULL
        AND rp.permission_key = 'admin.manage_tenant' AND rp.action = 'edit'::public.rbp_action)
    AND public.login_lockout_is_owner(p_tenant_id, u.id);
$$;

REVOKE ALL ON FUNCTION public.temporary_password_owner_emails(uuid) FROM PUBLIC, anon, authenticated, service_role, prisma_app;

-- ─── 5. Step 1: prepare ──────────────────────────────────────────────────────
-- Returns the person's auth_uid, read here and never taken from the form (D68 7d).
CREATE FUNCTION public.temporary_password_prepare(p_user_id uuid)
RETURNS uuid
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_auth_uid uuid := public.temporary_password_check(p_user_id);
BEGIN
  -- clock_timestamp(): Auth's transaction, and its password_changed_at, begin after this one commits.
  -- A mark under two minutes old (step 3's window) is another attempt in progress, this actor's own in
  -- another tab included: it is refused (reset.in_progress), never overwritten, so each attempt keeps its
  -- own proof and its own audit entry. The check above holds the person's row, so two prepares queue.
  INSERT INTO public.account_security_states AS s
    (user_id, tenant_id, temporary_password_pending_at, temporary_password_pending_by, updated_at)
  VALUES (p_user_id, public.requesting_tenant_id(), pg_catalog.clock_timestamp(), public.current_app_user_id(),
          pg_catalog.now())
  ON CONFLICT (user_id) DO UPDATE
    SET temporary_password_pending_at = EXCLUDED.temporary_password_pending_at,
        temporary_password_pending_by = EXCLUDED.temporary_password_pending_by,
        updated_at = EXCLUDED.updated_at
    WHERE s.temporary_password_pending_at IS NULL
       OR s.temporary_password_pending_at < pg_catalog.now() - interval '2 minutes';
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'reset.in_progress';
  END IF;
  RETURN v_auth_uid;
END;
$$;

REVOKE ALL ON FUNCTION public.temporary_password_prepare(uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.temporary_password_prepare(uuid) TO prisma_app;

-- ─── 6. Step 3: set ──────────────────────────────────────────────────────────
CREATE FUNCTION public.temporary_password_set(p_user_id uuid, p_ip inet, p_user_agent text)
RETURNS TABLE (
  audit_id uuid,
  expires_at timestamptz,
  unlocked boolean,
  person_name text,
  employee_id text,
  actor_name text,
  owner_emails text[]
)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant_id uuid;
  v_actor_id uuid;
  v_state public.account_security_states%ROWTYPE;
  v_account boolean;
  v_addresses integer;
  v_expires timestamptz := pg_catalog.now() + interval '24 hours';
  v_audit uuid;
BEGIN
  PERFORM public.temporary_password_check(p_user_id);
  v_tenant_id := public.requesting_tenant_id();
  v_actor_id := public.current_app_user_id();

  -- The person's addresses, locked (in ip_hash order) before the state row: the order of
  -- record_login_failure and unlock_account (account_login_failures, then account_security_states), so a
  -- failed sign-in during this step waits instead of deadlocking. Counted under that lock, so what the
  -- audit calls unlocked is what the UPDATE below clears. A refusal below rolls this back.
  SELECT (count(*) FILTER (WHERE l.locked_until > pg_catalog.now()))::integer INTO v_addresses
  FROM (
    SELECT f.locked_until
    FROM public.account_login_failures f
    WHERE f.tenant_id = v_tenant_id AND f.user_id = p_user_id
    ORDER BY f.ip_hash
    FOR UPDATE
  ) l;
  UPDATE public.account_login_failures
     SET failures = 0, window_started_at = NULL, lock_step = 0, locked_until = NULL
   WHERE tenant_id = v_tenant_id AND user_id = p_user_id
     AND (failures <> 0 OR lock_step <> 0 OR locked_until IS NOT NULL);

  SELECT s.* INTO v_state
  FROM public.account_security_states s
  WHERE s.tenant_id = v_tenant_id AND s.user_id = p_user_id
  FOR UPDATE;
  -- Auth changed the password after this actor's mark, and the mark is recent.
  IF NOT FOUND
     OR v_state.temporary_password_pending_by IS DISTINCT FROM v_actor_id
     OR v_state.temporary_password_pending_at IS NULL
     OR v_state.temporary_password_pending_at < pg_catalog.now() - interval '2 minutes'
     OR v_state.password_changed_at IS NULL
     OR v_state.password_changed_at <= v_state.temporary_password_pending_at THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'reset.not_set';
  END IF;

  -- What was locked (as unlock_account reads it): the temporary password must open the account.
  v_account := v_state.locked_until > pg_catalog.now() AND NOT public.login_lockout_is_owner(v_tenant_id, p_user_id);

  -- The tenant and the actor come from the session's claims (write_audit_log). No password, ever.
  v_audit := public.write_audit_log(NULL, NULL, 'USER_PASSWORD_RESET', 'user', p_user_id::text,
    pg_catalog.jsonb_build_object('method', 'temporary_password', 'outcome', 'set', 'expires_at', v_expires,
                                  'unlocked', COALESCE(v_account, false) OR v_addresses > 0),
    p_ip, p_user_agent);

  UPDATE public.account_security_states
     SET must_change_password = true,
         must_change_reason = 'reset',
         temporary_password_expires_at = v_expires,
         temporary_password_audit_id = v_audit,
         temporary_password_pending_at = NULL,
         temporary_password_pending_by = NULL,
         reset_link_sent_at = NULL,
         hr_recovery_pending_until = NULL,
         login_failures = 0,
         login_failures_since = NULL,
         locked_until = NULL,
         updated_at = pg_catalog.now()
   WHERE tenant_id = v_tenant_id AND user_id = p_user_id;

  RETURN QUERY
  SELECT v_audit, v_expires, COALESCE(v_account, false) OR v_addresses > 0,
         pg_catalog.concat_ws(' ', p.first_name, p.last_name), p.employee_id,
         pg_catalog.concat_ws(' ', a.first_name, a.last_name),
         public.temporary_password_owner_emails(v_tenant_id)
  FROM public.users p
  JOIN public.users a ON a.tenant_id = p.tenant_id AND a.id = v_actor_id
  WHERE p.tenant_id = v_tenant_id AND p.id = p_user_id;
END;
$$;

REVOKE ALL ON FUNCTION public.temporary_password_set(uuid, inet, text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.temporary_password_set(uuid, inet, text) TO prisma_app;

-- ─── 7. An attempt that did not end in step 3 ────────────────────────────────
-- Only over this actor's own recent mark: whoever prepared it records how it
-- ended, even if the key was taken from them meanwhile. 'refused': Auth said
-- no and nothing changed. 'unknown': Auth did not answer, and the change was
-- not seen. 'not_recorded': Auth changed it and step 3 failed, so the account
-- has a password nobody was shown and no required change.
CREATE FUNCTION public.temporary_password_abandon(p_user_id uuid, p_outcome text, p_ip inet, p_user_agent text)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant_id uuid := public.requesting_tenant_id();
  v_actor_id uuid := public.current_app_user_id();
BEGIN
  IF v_tenant_id IS NULL OR v_actor_id IS NULL THEN
    RAISE EXCEPTION 'D68: recording a temporary password needs a signed-in person of a tenant' USING ERRCODE = '42501';
  END IF;
  IF p_outcome IS NULL OR p_outcome NOT IN ('refused', 'unknown', 'not_recorded') THEN
    RAISE EXCEPTION 'D68: unknown outcome of a temporary password' USING ERRCODE = '22023';
  END IF;

  UPDATE public.account_security_states
     SET temporary_password_pending_at = NULL,
         temporary_password_pending_by = NULL,
         updated_at = pg_catalog.now()
   WHERE tenant_id = v_tenant_id AND user_id = p_user_id
     AND temporary_password_pending_by = v_actor_id
     AND temporary_password_pending_at >= pg_catalog.now() - interval '2 minutes';
  IF NOT FOUND THEN
    RETURN false;
  END IF;

  PERFORM public.write_audit_log(NULL, NULL, 'USER_PASSWORD_RESET', 'user', p_user_id::text,
    pg_catalog.jsonb_build_object('method', 'temporary_password', 'outcome', p_outcome), p_ip, p_user_agent);
  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.temporary_password_abandon(uuid, text, inet, text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.temporary_password_abandon(uuid, text, inet, text) TO prisma_app;

-- ─── 8. The person changed their password (redefined) ───────────────────────
-- As 20261224000100, and after a temporary password (reason 'reset') it also
-- writes PASSWORD_CHANGED_AFTER_RESET, linked to the reset's entry, and names
-- the Owners to notify. The caller keeps writing PASSWORD_CHANGED.
DROP FUNCTION public.account_password_change_recorded();

CREATE FUNCTION public.account_password_change_recorded(p_ip inet, p_user_agent text)
RETURNS TABLE (
  recorded boolean,
  reset_entry uuid,
  person_name text,
  employee_id text,
  owner_emails text[]
)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant_id uuid;
  v_user_id   uuid;
  v_reason    text;
  v_entry     uuid;
BEGIN
  SELECT a.tenant_id, a.user_id INTO v_tenant_id, v_user_id
  FROM public.session_account_tenant() a
  WHERE NOT a.tenant_suspended;
  IF v_user_id IS NULL THEN
    RETURN QUERY SELECT false, NULL::uuid, NULL::text, NULL::text, NULL::text[];
    RETURN;
  END IF;

  SELECT s.must_change_reason, s.temporary_password_audit_id INTO v_reason, v_entry
  FROM public.account_security_states s
  WHERE s.user_id = v_user_id
  FOR UPDATE;

  INSERT INTO public.account_security_states AS s
    (user_id, tenant_id, password_changed_at, must_change_password, must_change_reason, updated_at)
  VALUES (v_user_id, v_tenant_id, pg_catalog.now(), false, NULL, pg_catalog.now())
  ON CONFLICT (user_id) DO UPDATE
    SET password_changed_at = EXCLUDED.password_changed_at,
        must_change_password = false,
        must_change_reason = NULL,
        temporary_password_expires_at = NULL,
        temporary_password_audit_id = NULL,
        updated_at = EXCLUDED.updated_at;

  IF v_reason IS DISTINCT FROM 'reset' THEN
    RETURN QUERY SELECT true, NULL::uuid, NULL::text, NULL::text, NULL::text[];
    RETURN;
  END IF;

  -- The tenant and the actor (the person) come from the session's claims, as for PASSWORD_CHANGED.
  PERFORM public.write_audit_log(NULL, NULL, 'PASSWORD_CHANGED_AFTER_RESET', 'user', v_user_id::text,
    pg_catalog.jsonb_build_object('reset_entry', v_entry), p_ip, p_user_agent);
  RETURN QUERY
  SELECT true, v_entry, pg_catalog.concat_ws(' ', u.first_name, u.last_name), u.employee_id,
         public.temporary_password_owner_emails(v_tenant_id)
  FROM public.users u
  WHERE u.tenant_id = v_tenant_id AND u.id = v_user_id;
END;
$$;

REVOKE ALL ON FUNCTION public.account_password_change_recorded(inet, text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.account_password_change_recorded(inet, text) TO prisma_app;

-- ─── 9. What the change screen tells the person ──────────────────────────────
-- When the session's own account has a temporary password in force, its
-- expiry; otherwise NULL. Nothing of anyone else's.
CREATE FUNCTION public.account_temporary_password_notice()
RETURNS timestamptz
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT s.temporary_password_expires_at
  FROM public.session_account_tenant() a
  JOIN public.account_security_states s ON s.tenant_id = a.tenant_id AND s.user_id = a.user_id
  WHERE NOT a.tenant_suspended
    AND s.must_change_password
    AND s.must_change_reason = 'reset'
    AND s.temporary_password_expires_at > pg_catalog.now();
$$;

REVOKE ALL ON FUNCTION public.account_temporary_password_notice() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.account_temporary_password_notice() TO prisma_app;

-- ─── 10. The proof ───────────────────────────────────────────────────────────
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
    RAISE EXCEPTION 'D68 (6e-1): unexpected privileges on account_security_states: %', v_problem;
  END IF;

  SELECT count(*)::integer INTO v_count
  FROM pg_catalog.pg_proc p
  WHERE p.pronamespace = 'public'::regnamespace
    AND p.proname IN ('temporary_password_exempt_keys', 'temporary_password_check', 'temporary_password_owner_emails',
                      'temporary_password_prepare', 'temporary_password_set', 'temporary_password_abandon',
                      'account_password_change_recorded', 'account_temporary_password_notice');
  IF v_count <> 8 THEN
    RAISE EXCEPTION 'D68 (6e-1): % functions named as those of the temporary password, not 8', v_count;
  END IF;

  -- Each one: SECURITY DEFINER, owned by postgres, empty search_path, and executable by prisma_app alone (the
  -- helpers by nobody).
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
                 AND NOT (r.role = 'prisma_app' AND p.proname IN ('temporary_password_prepare', 'temporary_password_set',
                          'temporary_password_abandon', 'account_password_change_recorded',
                          'account_temporary_password_notice'))
             ) THEN 'executable by another role'
             WHEN p.proname IN ('temporary_password_prepare', 'temporary_password_set', 'temporary_password_abandon',
                                'account_password_change_recorded', 'account_temporary_password_notice')
                  AND NOT has_function_privilege('prisma_app', p.oid, 'EXECUTE') THEN 'not executable by prisma_app'
           END AS problem
    FROM pg_catalog.pg_proc p
    WHERE p.pronamespace = 'public'::regnamespace
      AND p.proname IN ('temporary_password_exempt_keys', 'temporary_password_check', 'temporary_password_owner_emails',
                        'temporary_password_prepare', 'temporary_password_set', 'temporary_password_abandon',
                        'account_password_change_recorded', 'account_temporary_password_notice')
  ) f
  WHERE f.problem IS NOT NULL;
  IF v_problem IS NOT NULL THEN
    RAISE EXCEPTION 'D68 (6e-1): temporary password functions: %', v_problem;
  END IF;

  -- Every exempt key is a sensitive key of the catalog: a typo would exempt nothing and say nothing.
  SELECT string_agg(k, ', ') INTO v_problem
  FROM pg_catalog.unnest(public.temporary_password_exempt_keys()) AS k
  WHERE NOT EXISTS (SELECT 1 FROM public.rbp_permission_catalog c WHERE c.key = k AND c.sensitive);
  IF v_problem IS NOT NULL THEN
    RAISE EXCEPTION 'D68 (6e-1): exempt keys that are not sensitive keys of the catalog: %', v_problem;
  END IF;

  -- The access token hook: still supabase_auth_admin's alone.
  IF has_function_privilege('anon', 'public.custom_access_token_hook(jsonb)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.custom_access_token_hook(jsonb)', 'EXECUTE')
     OR has_function_privilege('service_role', 'public.custom_access_token_hook(jsonb)', 'EXECUTE')
     OR has_function_privilege('prisma_app', 'public.custom_access_token_hook(jsonb)', 'EXECUTE')
     OR NOT has_function_privilege('supabase_auth_admin', 'public.custom_access_token_hook(jsonb)', 'EXECUTE') THEN
    RAISE EXCEPTION 'D68 (6e-1): custom_access_token_hook is executable by a role other than supabase_auth_admin';
  END IF;
END;
$$;

-- D68 — Phase 11 PR 6e-2: HR's one-time link for an account with a real
-- address (item 7d, decisions 14 and 15, with the user's decisions of
-- 2026-12-15 and the amendment of decision 15 by 6d-2).
--
-- HR asks, in «Cuentas de usuario», that Auth email a person a one-time
-- recovery link. HR never sees the link or a credential: the answer is the
-- request's status as HR reads it (queued, sent, failed), read later; the table
-- keeps five (queued, sending, sent, unknown, failed). The path is 6d-2's:
-- the worker's marker, Auth's public /recover with the anon key, the Send Email
-- Hook that accepts only what the worker prepared, the token read once and the
-- email built in memory with the tenant's branding. No service_role.
--
-- 1. account_reset_links: one row per request, written in the same transaction
--    as its audit entry, and the outbox the worker relays (D59's pattern: the
--    web enqueues through email_enqueuer, another connection, so pg-boss
--    cannot share the transaction). Its functions only; the one grant is
--    service_role's SELECT, as on every tenant table.
-- 2. account_security_states.recovery_origin: who asked for the marker,
--    'self' (6d-2) or 'hr' (this PR); set and cleared with the marker.
-- 3. reset_link_account: who may get a link at all (a real address, no SSO, an
--    active person and membership, a live tenant). password_reset_account
--    (6d-2) is it plus the tenant's self-service switch, so the rule is one.
-- 4. reset_access_check(person, method): 6e-1's checks of who may reset whom,
--    for both methods; temporary_password_check is its wrapper. A link needs a
--    real address (reset.reserved_address); the temporary password keeps its
--    own two refusals.
-- 5. reset_link_request (prisma_app): the checks, the row and
--    USER_PASSWORD_RESET {method link, outcome queued}, in one transaction.
-- 6. reset_links_recent (prisma_app): what HR reads, never an address, a token
--    or a link.
-- 7. The worker's steps (worker_app): claim (the relay), prepare (the marker
--    with origin 'hr', and hr_recovery_pending_until, before Auth is asked),
--    token (read once; the row is 'sending'), finish ('sent', 'failed', or
--    'unknown' when a send may have delivered). A row that reaches 'sending'
--    and is never finished closes as 'unknown' too, which acts as 'sent': the
--    cut fails closed, at the latest when the relay's sweep finds it 15
--    minutes after the request.
-- 8. The cut, at 'sent' (or 'unknown'): reset_link_sent_at is the instant
--    Auth made the token (rule 3 of item 7d from then on), and the person's
--    sessions begun before it, or begun by anything but a recovery link, end
--    in auth.sessions (decision 14). Never at a failure: nobody holds the link,
--    so the password stands. This departs from «reset_link_sent_at is set
--    then» (decision 15's steps, as the architect's review of 6d-2's amendment
--    reads them), which assumed a synchronous answer.
-- 9. send_email_hook: a recovery is accepted with a live marker of the worker,
--    for 'self' under 6d-2's rule and for 'hr' under item 3's rule while HR's
--    request is open. Every other email is still refused (422).
-- 10. password_reset_prepare sets origin 'self'; account_password_reset_completed
--    needs a session begun after reset_link_sent_at (rule 3) and also clears
--    the origin and 6e-1's temporary_password_audit_id.
-- 11. The queue account.reset_link, its own (not email.send, which the web may
--    write to): 4 retries 60 s apart, a job expires after 120 s.

-- ─── 1. The request and its outbox ───────────────────────────────────────────
CREATE TABLE public.account_reset_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  user_id uuid NOT NULL,
  requested_by uuid NOT NULL,
  requested_at timestamptz NOT NULL DEFAULT now(),
  -- The web request's id (D27), so the worker's log lines name it; never a secret.
  request_id text NOT NULL
    CONSTRAINT account_reset_links_request_id CHECK (char_length(request_id) BETWEEN 1 AND 128),
  -- USER_PASSWORD_RESET of the request (audit_logs is partitioned: no foreign key, as temporary_password_audit_id).
  audit_id uuid,
  status text NOT NULL DEFAULT 'queued'
    CONSTRAINT account_reset_links_status CHECK (status IN ('queued', 'sending', 'sent', 'failed', 'unknown')),
  -- The relay's lease.
  relayed_at timestamptz,
  -- When Auth made the token (auth.users.recovery_sent_at), read with it.
  token_at timestamptz,
  finished_at timestamptz,
  -- A closed list: never Auth's text or the SMTP server's.
  failure_code text
    CONSTRAINT account_reset_links_failure_code CHECK (failure_code IN ('expired', 'not_eligible', 'auth_refused',
      'auth_unavailable', 'no_token', 'no_tenant', 'send_failed')),
  CONSTRAINT account_reset_links_person_fkey FOREIGN KEY (tenant_id, user_id) REFERENCES public.users (tenant_id, id),
  CONSTRAINT account_reset_links_actor_fkey FOREIGN KEY (tenant_id, requested_by) REFERENCES public.users (tenant_id, id),
  CONSTRAINT account_reset_links_open CHECK ((status IN ('queued', 'sending')) = (finished_at IS NULL)),
  CONSTRAINT account_reset_links_failed_code CHECK ((status = 'failed') = (failure_code IS NOT NULL)),
  CONSTRAINT account_reset_links_token CHECK (status NOT IN ('sending', 'sent', 'unknown') OR token_at IS NOT NULL),
  CONSTRAINT account_reset_links_not_self CHECK (user_id <> requested_by)
);

-- One open request per person; the send hook looks it up inside Auth's transaction.
CREATE UNIQUE INDEX account_reset_links_one_open ON public.account_reset_links (user_id)
  WHERE status IN ('queued', 'sending');
-- The relay's claim and the sweep.
CREATE INDEX account_reset_links_queued ON public.account_reset_links (requested_at)
  WHERE status IN ('queued', 'sending');
-- What HR reads: the tenant's latest requests.
CREATE INDEX account_reset_links_recent ON public.account_reset_links (tenant_id, requested_at DESC);
-- The two foreign keys to users, each with its covering index (D25's advisor).
CREATE INDEX account_reset_links_person ON public.account_reset_links (tenant_id, user_id);
CREATE INDEX account_reset_links_actor ON public.account_reset_links (tenant_id, requested_by);

ALTER TABLE public.account_reset_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.account_reset_links FORCE ROW LEVEL SECURITY;

-- Written and read only through the functions below. The one grant is service_role's SELECT, as on
-- every tenant table (the platform's reader, never in the app; rls-isolation.test.ts): the rows hold
-- no token, link or address.
REVOKE ALL ON public.account_reset_links FROM PUBLIC, anon, authenticated, service_role, prisma_app, worker_app,
  email_enqueuer, supabase_auth_admin;
GRANT SELECT ON public.account_reset_links TO service_role;

CREATE POLICY account_reset_links_no_direct_access ON public.account_reset_links
  AS RESTRICTIVE FOR ALL TO PUBLIC USING (false) WITH CHECK (false);

-- ─── 2. The marker's origin ──────────────────────────────────────────────────
ALTER TABLE public.account_security_states ADD COLUMN recovery_origin text;

-- A marker set before this migration was 6d-2's.
-- backfill:begin
UPDATE public.account_security_states
   SET recovery_origin = 'self'
 WHERE recovery_requested_until IS NOT NULL AND recovery_origin IS NULL;
-- backfill:end

ALTER TABLE public.account_security_states
  ADD CONSTRAINT account_security_states_recovery_origin CHECK (recovery_origin IN ('self', 'hr')),
  ADD CONSTRAINT account_security_states_recovery_origin_with_marker
    CHECK ((recovery_requested_until IS NULL) = (recovery_origin IS NULL));

-- ─── 3. Who may get a link: one rule ─────────────────────────────────────────
CREATE FUNCTION public.reset_link_account(p_auth_uid uuid)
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
  WHERE au.id = p_auth_uid
    AND NOT au.is_sso_user
    AND au.deleted_at IS NULL
    AND au.email IS NOT NULL
    AND au.email NOT LIKE '%@accounts.invalid';
$$;

REVOKE ALL ON FUNCTION public.reset_link_account(uuid) FROM PUBLIC, anon, authenticated, service_role, prisma_app;

-- 6d-2's rule is this one plus the tenant's self-service switch.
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
   AND p.self_service_reset_enabled;
$$;

REVOKE ALL ON FUNCTION public.password_reset_account(uuid) FROM PUBLIC, anon, authenticated, service_role, prisma_app;

-- ─── 4. Who may reset whom (internal) ────────────────────────────────────────
-- 6e-1's temporary_password_check, for both methods, in the same order and with
-- the same codes. Raises or returns the person's auth_uid. Takes the tenant's
-- RBP lock (shared) and locks the person's users row for the rest of the
-- caller's transaction.
CREATE FUNCTION public.reset_access_check(p_user_id uuid, p_method text)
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
  IF p_method IS NULL OR p_method NOT IN ('temporary_password', 'link') THEN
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

  IF p_method = 'link' THEN
    -- The same test as reset_link_account: a reserved address gets 6e-1's temporary password instead.
    IF v_email LIKE '%@accounts.invalid' THEN
      RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'reset.reserved_address';
    END IF;
    RETURN v_auth_uid;
  END IF;

  -- The temporary password (6e-1): a real address gets HR's link.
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

REVOKE ALL ON FUNCTION public.reset_access_check(uuid, text) FROM PUBLIC, anon, authenticated, service_role, prisma_app;

-- 6e-1's callers keep their function; its body is now the shared check.
CREATE OR REPLACE FUNCTION public.temporary_password_check(p_user_id uuid)
RETURNS uuid
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  RETURN public.reset_access_check(p_user_id, 'temporary_password');
END;
$$;

REVOKE ALL ON FUNCTION public.temporary_password_check(uuid) FROM PUBLIC, anon, authenticated, service_role, prisma_app;

-- ─── 5. The cut and the close (internal) ─────────────────────────────────────
-- Closes an open request. 'sent' and 'unknown' (a token read, never confirmed)
-- cut the old password and sessions: reset_link_sent_at is the instant Auth
-- made the token, and the person's sessions begun before it, or begun by
-- anything but a recovery link, end. A session begun by this link stays. When
-- a password was already set after the token (the person used the link before
-- this ran), the mark is not written: rule 3 would refuse the new password.
-- 'failed' changes nothing on the account: nobody holds a link, and
-- hr_recovery_pending_until expires by itself (an earlier link may still be
-- in use). The caller holds the request's row.
CREATE FUNCTION public.reset_link_close(p_link_id uuid, p_status text, p_code text)
RETURNS void
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_link public.account_reset_links%ROWTYPE;
  v_auth uuid;
BEGIN
  IF p_status IS NULL OR p_status NOT IN ('sent', 'failed', 'unknown') THEN
    RAISE EXCEPTION 'D68: unknown outcome of a reset link' USING ERRCODE = '22023';
  END IF;

  UPDATE public.account_reset_links l
     SET status = p_status,
         failure_code = CASE WHEN p_status = 'failed' THEN p_code END,
         finished_at = pg_catalog.now()
   WHERE l.id = p_link_id AND l.status IN ('queued', 'sending')
  RETURNING l.* INTO v_link;
  IF NOT FOUND OR p_status = 'failed' THEN
    RETURN;
  END IF;

  SELECT u.auth_uid INTO v_auth
  FROM public.users u
  WHERE u.tenant_id = v_link.tenant_id AND u.id = v_link.user_id;

  -- prepare made the state row; an account without one gets it here, so the mark never depends on it.
  INSERT INTO public.account_security_states AS s (user_id, tenant_id, reset_link_sent_at, updated_at)
  VALUES (v_link.user_id, v_link.tenant_id, v_link.token_at, pg_catalog.now())
  ON CONFLICT (user_id) DO UPDATE
    SET reset_link_sent_at = EXCLUDED.reset_link_sent_at,
        updated_at = EXCLUDED.updated_at
    WHERE s.password_changed_at IS NULL OR s.password_changed_at < EXCLUDED.reset_link_sent_at;

  IF FOUND THEN
    DELETE FROM auth.sessions s
     WHERE s.user_id = v_auth
       AND (s.created_at < v_link.token_at
            OR NOT EXISTS (SELECT 1 FROM auth.mfa_amr_claims c
                           WHERE c.session_id = s.id AND c.authentication_method IN ('otp', 'recovery')));
  ELSE
    -- The person already set a password from the link: only what predates the token ends.
    DELETE FROM auth.sessions s
     WHERE s.user_id = v_auth AND s.created_at < v_link.token_at;
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.reset_link_close(uuid, text, text) FROM PUBLIC, anon, authenticated, service_role, prisma_app;

-- ─── 6. HR's request (the web) ───────────────────────────────────────────────
CREATE FUNCTION public.reset_link_request(p_user_id uuid, p_request_id text, p_ip inet, p_user_agent text)
RETURNS TABLE (
  link_id uuid,
  requested_at timestamptz,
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
  v_stale record;
  v_link uuid;
  v_at timestamptz;
  v_audit uuid;
BEGIN
  PERFORM public.reset_access_check(p_user_id, 'link');
  v_tenant_id := public.requesting_tenant_id();
  v_actor_id := public.current_app_user_id();
  IF p_request_id IS NULL OR char_length(p_request_id) NOT BETWEEN 1 AND 128 THEN
    RAISE EXCEPTION 'D68: a reset link needs the web request''s id' USING ERRCODE = '22023';
  END IF;

  -- A request of this person that outlived the link's 15 minutes closes first (as the relay's sweep would).
  FOR v_stale IN
    SELECT l.id, l.status
    FROM public.account_reset_links l
    WHERE l.tenant_id = v_tenant_id AND l.user_id = p_user_id
      AND l.status IN ('queued', 'sending')
      AND l.requested_at < pg_catalog.now() - interval '15 minutes'
    FOR UPDATE
  LOOP
    PERFORM public.reset_link_close(v_stale.id, CASE WHEN v_stale.status = 'sending' THEN 'unknown' ELSE 'failed' END,
                                    'expired');
  END LOOP;

  IF EXISTS (
    SELECT 1 FROM public.account_reset_links l
    WHERE l.tenant_id = v_tenant_id AND l.user_id = p_user_id AND l.status IN ('queued', 'sending')
  ) THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'reset.link_in_progress';
  END IF;

  INSERT INTO public.account_reset_links (tenant_id, user_id, requested_by, request_id)
  VALUES (v_tenant_id, p_user_id, v_actor_id, p_request_id)
  RETURNING id, account_reset_links.requested_at INTO v_link, v_at;

  -- The tenant and the actor come from the session's claims (write_audit_log). No address, token or link.
  v_audit := public.write_audit_log(NULL, NULL, 'USER_PASSWORD_RESET', 'user', p_user_id::text,
    pg_catalog.jsonb_build_object('method', 'link', 'outcome', 'queued', 'link_id', v_link), p_ip, p_user_agent);

  UPDATE public.account_reset_links SET audit_id = v_audit WHERE id = v_link;

  RETURN QUERY
  SELECT v_link, v_at,
         pg_catalog.concat_ws(' ', p.first_name, p.last_name), p.employee_id,
         pg_catalog.concat_ws(' ', a.first_name, a.last_name),
         public.temporary_password_owner_emails(v_tenant_id)
  FROM public.users p
  JOIN public.users a ON a.tenant_id = p.tenant_id AND a.id = v_actor_id
  WHERE p.tenant_id = v_tenant_id AND p.id = p_user_id;
END;
$$;

REVOKE ALL ON FUNCTION public.reset_link_request(uuid, text, inet, text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.reset_link_request(uuid, text, inet, text) TO prisma_app;

-- ─── 7. What HR reads ────────────────────────────────────────────────────────
-- The tenant's requests of the last 24 h for people inside a population of a
-- live grant of the key (view or edit), newest first, at most 20: the person,
-- who asked, the status and its times; never an address, a token or a link.
CREATE FUNCTION public.reset_links_recent()
RETURNS TABLE (
  link_id uuid,
  person_id uuid,
  person_name text,
  employee_id text,
  requested_at timestamptz,
  requested_by_name text,
  status text,
  failure_code text,
  finished_at timestamptz,
  expires_at timestamptz
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant_id uuid := public.requesting_tenant_id();
  v_actor_id uuid := public.current_app_user_id();
BEGIN
  IF v_tenant_id IS NULL
     OR v_actor_id IS NULL
     OR NOT public.requesting_aal2()
     OR NOT (public.rbp_has_permission('admin.reset_user_access', 'view'::public.rbp_action)
             OR public.rbp_has_permission('admin.reset_user_access', 'edit'::public.rbp_action))
     OR NOT EXISTS (SELECT 1 FROM public.tenants t WHERE t.id = v_tenant_id AND t.suspended_at IS NULL) THEN
    RAISE EXCEPTION 'D68: reading reset links needs admin.reset_user_access at AAL2, in its tenant'
      USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  SELECT l.id, l.user_id,
         pg_catalog.concat_ws(' ', p.first_name, p.last_name), p.employee_id,
         l.requested_at,
         pg_catalog.concat_ws(' ', a.first_name, a.last_name),
         l.status, l.failure_code, l.finished_at,
         CASE WHEN l.status IN ('sent', 'unknown') THEN l.token_at + interval '15 minutes' END
  FROM public.account_reset_links l
  JOIN public.users p ON p.tenant_id = l.tenant_id AND p.id = l.user_id
  JOIN public.users a ON a.tenant_id = l.tenant_id AND a.id = l.requested_by
  WHERE l.tenant_id = v_tenant_id
    AND l.requested_at > pg_catalog.now() - interval '24 hours'
    AND EXISTS (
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
        AND rp.permission_key = 'admin.reset_user_access'
        AND rp.action IN ('view'::public.rbp_action, 'edit'::public.rbp_action)
        AND (rg.target_population = 'all'
             OR public.rbp_target_in_population(v_tenant_id, v_actor_id, l.user_id,
                                                rg.target_population::text, rg.target_group_id)))
  ORDER BY l.requested_at DESC
  LIMIT 20;
END;
$$;

REVOKE ALL ON FUNCTION public.reset_links_recent() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.reset_links_recent() TO prisma_app;

-- ─── 8. The relay's claim (the worker) ───────────────────────────────────────
-- Closes requests older than the link's 15 minutes ('queued' as failed and
-- expired; 'sending' as unknown, which cuts), then claims queued ones with a
-- 2-minute lease. Each claimed row becomes one job, its id the job's id.
CREATE FUNCTION public.reset_link_claim(p_limit integer)
RETURNS TABLE (id uuid, tenant_id uuid, user_id uuid)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_limit integer := least(greatest(coalesce(p_limit, 1), 1), 500);
  v_stale record;
BEGIN
  FOR v_stale IN
    SELECT l.id, l.status
    FROM public.account_reset_links l
    WHERE l.status IN ('queued', 'sending') AND l.requested_at < pg_catalog.now() - interval '15 minutes'
    ORDER BY l.requested_at
    LIMIT v_limit
    FOR UPDATE SKIP LOCKED
  LOOP
    PERFORM public.reset_link_close(v_stale.id, CASE WHEN v_stale.status = 'sending' THEN 'unknown' ELSE 'failed' END,
                                    'expired');
  END LOOP;

  RETURN QUERY
  WITH claimed AS (
    SELECT l.id FROM public.account_reset_links l
    WHERE l.status = 'queued'
      AND l.requested_at >= pg_catalog.now() - interval '15 minutes'
      AND (l.relayed_at IS NULL OR l.relayed_at < pg_catalog.now() - interval '2 minutes')
    ORDER BY l.requested_at
    LIMIT v_limit
    FOR UPDATE SKIP LOCKED
  )
  UPDATE public.account_reset_links l SET relayed_at = pg_catalog.now()
  FROM claimed WHERE l.id = claimed.id
  RETURNING l.id, l.tenant_id, l.user_id;
END;
$$;

REVOKE ALL ON FUNCTION public.reset_link_claim(integer) FROM PUBLIC, anon, authenticated, service_role, prisma_app;
GRANT EXECUTE ON FUNCTION public.reset_link_claim(integer) TO worker_app;

-- ─── 9. The worker's marker for HR ───────────────────────────────────────────
-- No row: the request is closed, not this account's, too old (closed as
-- failed, expired), or the account may no longer get a link (closed as failed,
-- not_eligible). ready false: Auth
-- made a link for the account in the last 60 s, or another marker is live or
-- was accepted less than 60 s ago; the job waits and tries again.
-- hr_recovery_pending_until (rule 1 of item 7d) is written here, before Auth
-- is asked, and only on the way to Auth.
CREATE FUNCTION public.reset_link_prepare(p_link_id uuid, p_tenant_id uuid, p_user_id uuid)
RETURNS TABLE (email text, tenant_slug text, request_id text, ready boolean)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_link public.account_reset_links%ROWTYPE;
  v_auth uuid;
  v_email text;
  v_slug text;
BEGIN
  SELECT l.* INTO v_link
  FROM public.account_reset_links l
  WHERE l.id = p_link_id AND l.tenant_id = p_tenant_id AND l.user_id = p_user_id
  FOR UPDATE;
  IF NOT FOUND OR v_link.status <> 'queued' THEN
    RETURN;
  END IF;
  IF v_link.requested_at < pg_catalog.now() - interval '15 minutes' THEN
    PERFORM public.reset_link_close(v_link.id, 'failed', 'expired');
    RETURN;
  END IF;

  SELECT a.email, a.tenant_slug, u.auth_uid
  INTO v_email, v_slug, v_auth
  FROM public.users u
  CROSS JOIN LATERAL public.reset_link_account(u.auth_uid) a
  WHERE u.tenant_id = p_tenant_id AND u.id = p_user_id
    AND a.user_id = u.id AND a.tenant_id = u.tenant_id;
  IF v_email IS NULL THEN
    PERFORM public.reset_link_close(v_link.id, 'failed', 'not_eligible');
    RETURN;
  END IF;

  IF EXISTS (
    SELECT 1 FROM auth.users au
    WHERE au.id = v_auth AND au.recovery_sent_at > pg_catalog.now() - interval '60 seconds'
  ) THEN
    RETURN QUERY SELECT NULL::text, NULL::text, v_link.request_id, false;
    RETURN;
  END IF;

  INSERT INTO public.account_security_states AS s
    (user_id, tenant_id, recovery_requested_until, recovery_origin, hr_recovery_pending_until, updated_at)
  VALUES (p_user_id, p_tenant_id, pg_catalog.now() + interval '10 seconds', 'hr',
          pg_catalog.now() + interval '16 minutes', pg_catalog.now())
  ON CONFLICT (user_id) DO UPDATE
    SET recovery_requested_until = EXCLUDED.recovery_requested_until,
        recovery_origin = EXCLUDED.recovery_origin,
        hr_recovery_pending_until = GREATEST(s.hr_recovery_pending_until, EXCLUDED.hr_recovery_pending_until),
        updated_at = EXCLUDED.updated_at
    WHERE NOT COALESCE(s.recovery_requested_until > pg_catalog.now(), false)
      AND NOT COALESCE(s.recovery_accepted_at > pg_catalog.now() - interval '60 seconds', false);
  IF NOT FOUND THEN
    RETURN QUERY SELECT NULL::text, NULL::text, v_link.request_id, false;
    RETURN;
  END IF;

  RETURN QUERY SELECT v_email, v_slug, v_link.request_id, true;
END;
$$;

REVOKE ALL ON FUNCTION public.reset_link_prepare(uuid, uuid, uuid) FROM PUBLIC, anon, authenticated, service_role, prisma_app;
GRANT EXECUTE ON FUNCTION public.reset_link_prepare(uuid, uuid, uuid) TO worker_app;

-- ─── 10. The live token, once (the worker) ───────────────────────────────────
-- After Auth accepted HR's marker: the token, once, and the request becomes
-- 'sending' with the instant Auth made it. hr_recovery_pending_until lasts as
-- long as the link (otp_expiry, 900 s, from that instant), never less than an
-- earlier link's. NULL: nothing to read. The request is not 'queued' or is
-- older than 15 minutes, Auth's acceptance is gone, or Auth holds no token of
-- its own shape made in the last 60 s for the account.
CREATE FUNCTION public.reset_link_token(p_link_id uuid)
RETURNS text
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_link public.account_reset_links%ROWTYPE;
  v_token text;
  v_made timestamptz;
BEGIN
  SELECT l.* INTO v_link FROM public.account_reset_links l WHERE l.id = p_link_id FOR UPDATE;
  IF NOT FOUND OR v_link.status <> 'queued' OR v_link.requested_at < pg_catalog.now() - interval '15 minutes' THEN
    RETURN NULL;
  END IF;

  UPDATE public.account_security_states s
     SET recovery_accepted_at = NULL,
         updated_at = pg_catalog.now()
   WHERE s.tenant_id = v_link.tenant_id
     AND s.user_id = v_link.user_id
     AND s.recovery_accepted_at > pg_catalog.now() - interval '60 seconds';
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT au.recovery_token, au.recovery_sent_at
  INTO v_token, v_made
  FROM public.users u
  JOIN auth.users au ON au.id = u.auth_uid
  WHERE u.tenant_id = v_link.tenant_id
    AND u.id = v_link.user_id
    AND au.recovery_sent_at > pg_catalog.now() - interval '60 seconds'
    AND au.recovery_token ~ '^[0-9a-f]{56}$';
  IF v_token IS NULL THEN
    RETURN NULL;
  END IF;

  UPDATE public.account_reset_links SET status = 'sending', token_at = v_made WHERE id = v_link.id;
  UPDATE public.account_security_states s
     SET hr_recovery_pending_until = GREATEST(s.hr_recovery_pending_until, v_made + interval '15 minutes'),
         updated_at = pg_catalog.now()
   WHERE s.tenant_id = v_link.tenant_id AND s.user_id = v_link.user_id;
  RETURN v_token;
END;
$$;

REVOKE ALL ON FUNCTION public.reset_link_token(uuid) FROM PUBLIC, anon, authenticated, service_role, prisma_app;
GRANT EXECUTE ON FUNCTION public.reset_link_token(uuid) TO worker_app;

-- ─── 11. The outcome (the worker) ────────────────────────────────────────────
-- 'sent' only from 'sending' (the email left with the token read here);
-- 'unknown' only from 'sending' too (the mail server never answered, so the
-- email may have left: the cut fails closed); a repeat of either answers true,
-- so the worker may retry this call. 'failed' from 'queued' or 'sending', with
-- a code of the closed list. False: the request was already closed otherwise.
CREATE FUNCTION public.reset_link_finish(p_link_id uuid, p_outcome text, p_code text)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_status text;
BEGIN
  IF p_outcome IS NULL OR p_outcome NOT IN ('sent', 'failed', 'unknown')
     OR (p_outcome = 'failed') <> (p_code IS NOT NULL) THEN
    RAISE EXCEPTION 'D68: a reset link ends sent, unknown, or failed with a code' USING ERRCODE = '22023';
  END IF;

  SELECT l.status INTO v_status FROM public.account_reset_links l WHERE l.id = p_link_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  IF v_status = p_outcome AND p_outcome IN ('sent', 'unknown') THEN
    RETURN true;
  END IF;
  IF (p_outcome IN ('sent', 'unknown') AND v_status <> 'sending') OR v_status NOT IN ('queued', 'sending') THEN
    RETURN false;
  END IF;

  PERFORM public.reset_link_close(p_link_id, p_outcome, p_code);
  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.reset_link_finish(uuid, text, text) FROM PUBLIC, anon, authenticated, service_role, prisma_app;
GRANT EXECUTE ON FUNCTION public.reset_link_finish(uuid, text, text) TO worker_app;

-- ─── 12. 6d-2's marker says its origin (redefined) ──────────────────────────
CREATE OR REPLACE FUNCTION public.password_reset_prepare(p_tenant_id uuid, p_user_id uuid)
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

  INSERT INTO public.account_security_states AS s (user_id, tenant_id, recovery_requested_until, recovery_origin, updated_at)
  VALUES (p_user_id, p_tenant_id, pg_catalog.now() + interval '10 seconds', 'self', pg_catalog.now())
  ON CONFLICT (user_id) DO UPDATE
    SET recovery_requested_until = EXCLUDED.recovery_requested_until,
        recovery_origin = EXCLUDED.recovery_origin,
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

-- ─── 13. Auth's Send Email Hook (redefined) ─────────────────────────────────
-- A recovery needs a live marker of the worker: 'self' under 6d-2's rule (the
-- tenant's self-service on), 'hr' under reset_link_account while HR's request
-- is open (the tenant's switch does not apply). The marker and its origin go
-- together. It only reads account_reset_links: the worker's steps lock that
-- row before the state row, and this runs inside Auth's transaction.
CREATE OR REPLACE FUNCTION public.send_email_hook(event jsonb)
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
           recovery_origin = NULL,
           recovery_accepted_at = pg_catalog.now(),
           updated_at = pg_catalog.now()
      FROM public.users u
     WHERE u.auth_uid::text = event #>> '{user,id}'
       AND s.user_id = u.id
       AND s.tenant_id = u.tenant_id
       AND s.recovery_requested_until > pg_catalog.now()
       AND (
         (s.recovery_origin = 'self'
          AND EXISTS (
            SELECT 1 FROM public.password_reset_account(u.auth_uid) a
            WHERE a.user_id = u.id AND a.tenant_id = u.tenant_id))
         OR (s.recovery_origin = 'hr'
             AND EXISTS (
               SELECT 1 FROM public.reset_link_account(u.auth_uid) a
               WHERE a.user_id = u.id AND a.tenant_id = u.tenant_id)
             AND EXISTS (
               SELECT 1 FROM public.account_reset_links l
               WHERE l.tenant_id = u.tenant_id AND l.user_id = u.id AND l.status = 'queued'))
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

-- ─── 14. The reset completed (redefined) ─────────────────────────────────────
-- As 6d-2's, plus rule 3 of item 7d: after HR's link, only a session begun
-- after it completes the reset. It also clears the marker's origin and 6e-1's
-- temporary_password_audit_id.
CREATE OR REPLACE FUNCTION public.account_password_reset_completed(p_session_id uuid, p_ip inet, p_user_agent text)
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

  -- After HR's link, a session begun before it does not complete the reset (rule 3).
  IF EXISTS (
    SELECT 1 FROM public.account_security_states st
    WHERE st.user_id = v_user_id AND st.tenant_id = v_tenant_id
      AND st.reset_link_sent_at IS NOT NULL AND v_started <= st.reset_link_sent_at
  ) THEN
    RAISE EXCEPTION 'D68: after HR''s link, the reset is completed only from a session that link began'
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
         temporary_password_audit_id = NULL,
         hr_recovery_pending_until = NULL,
         reset_link_sent_at = NULL,
         login_failures = 0,
         login_failures_since = NULL,
         locked_until = NULL,
         recovery_requested_until = NULL,
         recovery_origin = NULL,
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

-- ─── 15. The queue ───────────────────────────────────────────────────────────
-- Its own, not email.send (which email_enqueuer may write to): a job the web
-- must never make. Auth asks 60 s between two links of one address, so the
-- retries wait 60 s without backoff; four of them stay inside the link's 15
-- minutes. A job that runs past 120 s expires and is tried again (its row is
-- then 'sending', and prepare drops it). Finished jobs go after one day.
SELECT pgboss.create_queue(
  'account.reset_link',
  '{"policy":"standard","retryLimit":4,"retryDelay":60,"retryBackoff":false,"expireInSeconds":120,"deadLetter":"system.dead_letter","deleteAfterSeconds":86400}'::jsonb
);

-- ─── 16. The proof ───────────────────────────────────────────────────────────
DO $$
DECLARE
  v_problem text;
  v_count integer;
BEGIN
  -- Both tables: service_role's SELECT (every tenant table's) and nothing else for these roles.
  SELECT string_agg(DISTINCT t.tbl || ' ' || r.role || ' ' || p.priv, '; ')
  INTO v_problem
  FROM (VALUES ('public.account_security_states'), ('public.account_reset_links')) AS t (tbl)
  CROSS JOIN (VALUES ('anon'), ('authenticated'), ('service_role'), ('prisma_app'), ('supabase_auth_admin'),
                     ('worker_app'), ('email_enqueuer')) AS r (role)
  CROSS JOIN (VALUES ('SELECT'), ('INSERT'), ('UPDATE'), ('DELETE')) AS p (priv)
  WHERE NOT (r.role = 'service_role' AND p.priv = 'SELECT')
    AND (has_table_privilege(r.role, t.tbl, p.priv)
         OR (p.priv <> 'DELETE' AND has_any_column_privilege(r.role, t.tbl, p.priv)));
  IF v_problem IS NOT NULL THEN
    RAISE EXCEPTION 'D68 (6e-2): unexpected privileges: %', v_problem;
  END IF;
  IF NOT has_table_privilege('service_role', 'public.account_reset_links', 'SELECT') THEN
    RAISE EXCEPTION 'D68 (6e-2): service_role must read public.account_reset_links, as every tenant table';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_class c
    WHERE c.oid = 'public.account_reset_links'::regclass AND c.relrowsecurity AND c.relforcerowsecurity
  ) THEN
    RAISE EXCEPTION 'D68 (6e-2): account_reset_links needs ENABLE and FORCE ROW LEVEL SECURITY';
  END IF;

  SELECT count(*)::integer INTO v_count
  FROM pg_catalog.pg_proc p
  WHERE p.pronamespace = 'public'::regnamespace
    AND p.proname IN ('reset_link_account', 'password_reset_account', 'reset_access_check', 'temporary_password_check',
                      'reset_link_close', 'reset_link_request', 'reset_links_recent', 'reset_link_claim',
                      'reset_link_prepare', 'reset_link_token', 'reset_link_finish', 'password_reset_prepare',
                      'send_email_hook', 'account_password_reset_completed');
  IF v_count <> 14 THEN
    RAISE EXCEPTION 'D68 (6e-2): % functions named as those of the reset link, not 14', v_count;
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
    JOIN (VALUES ('reset_link_account', NULL), ('password_reset_account', NULL), ('reset_access_check', NULL),
                 ('temporary_password_check', NULL), ('reset_link_close', NULL),
                 ('reset_link_request', 'prisma_app'), ('reset_links_recent', 'prisma_app'),
                 ('account_password_reset_completed', 'prisma_app'),
                 ('reset_link_claim', 'worker_app'), ('reset_link_prepare', 'worker_app'),
                 ('reset_link_token', 'worker_app'), ('reset_link_finish', 'worker_app'),
                 ('password_reset_prepare', 'worker_app'),
                 ('send_email_hook', 'supabase_auth_admin')) AS e (proname, role)
      ON e.proname = p.proname
    WHERE p.pronamespace = 'public'::regnamespace
  ) f
  WHERE f.problem IS NOT NULL;
  IF v_problem IS NOT NULL THEN
    RAISE EXCEPTION 'D68 (6e-2): reset link functions: %', v_problem;
  END IF;

  -- The access token hook: still supabase_auth_admin's alone.
  IF has_function_privilege('anon', 'public.custom_access_token_hook(jsonb)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.custom_access_token_hook(jsonb)', 'EXECUTE')
     OR has_function_privilege('service_role', 'public.custom_access_token_hook(jsonb)', 'EXECUTE')
     OR has_function_privilege('prisma_app', 'public.custom_access_token_hook(jsonb)', 'EXECUTE')
     OR NOT has_function_privilege('supabase_auth_admin', 'public.custom_access_token_hook(jsonb)', 'EXECUTE') THEN
    RAISE EXCEPTION 'D68 (6e-2): custom_access_token_hook is executable by a role other than supabase_auth_admin';
  END IF;

  -- The cut ends sessions in auth.sessions as postgres (decision 14), without service_role.
  IF NOT has_table_privilege('postgres', 'auth.sessions', 'DELETE') THEN
    RAISE EXCEPTION 'D68 (6e-2): postgres cannot end sessions in auth.sessions';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pgboss.queue q
    WHERE q.name = 'account.reset_link' AND q.retry_limit = 4 AND q.retry_delay = 60 AND NOT q.retry_backoff
      AND q.expire_seconds = 120 AND q.dead_letter = 'system.dead_letter'
  ) THEN
    RAISE EXCEPTION 'D68 (6e-2): the queue account.reset_link is missing or has other options';
  END IF;
END;
$$;

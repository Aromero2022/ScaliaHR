-- D68 (Phase 11 PR 6d-1, items 7a and 7b, decision 13 with adjustment b): the
-- progressive lockout of the app's sign-in, counted per account.
--
-- 1. Where it is kept.
--    - account_login_failures: one row per account and client IP, the IP as a
--      hash the app computes (base64url SHA-256, as D28's keys; the raw address
--      is never stored). It counts the failures of that IP against that
--      account and holds that IP's lock.
--    - account_security_states gains the account-wide count and lock, and
--      lock_notified_at for the email (at most one per account in 24 h).
--    Both deny every direct access (RESTRICTIVE USING false, no grant to an
--    app role); only the SECURITY DEFINER functions below write them.
--
-- 2. The rules, with the tenant's lockout_threshold (T; NULL turns the lockout
--    off) and lockout_steps_minutes (S) of tenant_login_policies:
--    - a failure is counted in a fixed window of 15 minutes;
--    - T failures of one IP lock that IP out of the account for the next step
--      of S (the first lock S[1], the next S[2], up to the last); the step
--      starts again after a day without failures from that IP, a successful
--      sign-in from it, or an unlock;
--    - 3·T failures from any IP lock the account from every IP for
--      least(15, the last step) minutes, never for an Owner (whoever holds RBP
--      safeguard 3's three keys);
--    - an attempt during a lock is not counted: while the whole account is
--      locked, record_login_failure returns before touching any row; while
--      only that IP is locked, only its last_failure_at moves;
--    - a successful sign-in resets that IP's count and the account-wide one.
--    An identifier that matches no account writes nothing: the account is
--    found as 6c finds it (auth.users.email, unique in the instance, D57, not
--    an SSO user, then users.auth_uid; the employee number was already scoped by the requested
--    tenant when the app looked the address up).
--
-- 3. The functions, all SECURITY DEFINER with an empty search_path and owned
--    by postgres; the five below executable by prisma_app alone, the two
--    helpers (login_lockout_account, login_lockout_is_owner) by no role:
--    - login_locked(email, ip_hash): whether this attempt meets a lock;
--    - record_login_failure(email, ip_hash): counts one failure; when a lock
--      starts it writes ACCOUNT_LOCKED as the platform, and returns one row
--      (the tenant and the lock's minutes) when the person is to be warned by
--      email (once in 24 h), else none;
--    - record_login_success(email, ip_hash);
--    - locked_accounts(): the locked accounts of the caller's tenant, with
--      admin.manage_user_accounts (view or edit) and AAL2; none while the
--      tenant's lockout is off, as login_locked then applies none;
--    - unlock_account(user_id, ip, user_agent): when the account has a lock
--      stored (an address's, or its own unless it is an Owner's), clears every
--      lock and count of it (an account of the caller's tenant, with the key
--      at edit and AAL2) and writes ACCOUNT_UNLOCKED; with nothing locked it
--      changes nothing.
--    A lock never ends a session the person already has (adjustment b): the
--    functions touch no Auth table.
--
-- 4. audit_logs_actor_guard (D64) lets a postgres-owned function write
--    ACCOUNT_LOCKED as the platform. A sign-in has no session and no user of
--    the tenant acting, and prisma_app is not the platform; the exception is
--    that one action on a user, inserted by a function running as postgres
--    (current_user), which no app role can become; record_login_failure, the
--    only such function prisma_app may execute, writes it with no user.

-- ─── 1. The account-wide state ───────────────────────────────────────────────

ALTER TABLE public.account_security_states
  ADD COLUMN login_failures smallint NOT NULL DEFAULT 0
    CONSTRAINT account_security_states_login_failures CHECK (login_failures >= 0),
  ADD COLUMN login_failures_since timestamptz,
  ADD COLUMN locked_until timestamptz,
  ADD COLUMN lock_notified_at timestamptz;

-- ─── 2. The count per account and IP ─────────────────────────────────────────

CREATE TABLE public.account_login_failures (
  user_id uuid NOT NULL,
  -- Leaves only with its tenant, as account_security_states.
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  -- base64url SHA-256 (43 characters): never an address.
  ip_hash text NOT NULL
    CONSTRAINT account_login_failures_ip_hash CHECK (ip_hash ~ '^[A-Za-z0-9_-]{43}$'),
  failures smallint NOT NULL DEFAULT 0
    CONSTRAINT account_login_failures_failures CHECK (failures >= 0),
  window_started_at timestamptz,
  -- The step of S the last lock used (0: none yet).
  lock_step smallint NOT NULL DEFAULT 0
    CONSTRAINT account_login_failures_lock_step CHECK (lock_step BETWEEN 0 AND 5),
  locked_until timestamptz,
  last_failure_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT account_login_failures_pkey PRIMARY KEY (user_id, ip_hash),
  CONSTRAINT account_login_failures_user_fkey
    FOREIGN KEY (tenant_id, user_id) REFERENCES public.users (tenant_id, id)
);

-- The foreign key's columns (D25 advisor) and the tenant's list of locks.
CREATE INDEX account_login_failures_tenant_user ON public.account_login_failures (tenant_id, user_id);

ALTER TABLE public.account_login_failures ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.account_login_failures FORCE ROW LEVEL SECURITY;

REVOKE ALL ON public.account_login_failures FROM PUBLIC, anon, authenticated, service_role, prisma_app;
GRANT SELECT ON public.account_login_failures TO service_role;

CREATE POLICY account_login_failures_no_direct_access ON public.account_login_failures
  AS RESTRICTIVE FOR ALL TO PUBLIC USING (false) WITH CHECK (false);

-- ─── 3. Internal helpers: no role but their owner executes them ──────────────

-- The account an address signs in to, or none.
CREATE FUNCTION public.login_lockout_account(p_email text)
RETURNS TABLE (user_id uuid, tenant_id uuid, threshold smallint, steps smallint[])
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  -- Auth's address is unique in the instance (D57) and stored in lower case; users.auth_uid is unique.
  SELECT u.id, u.tenant_id, p.lockout_threshold, p.lockout_steps_minutes
  FROM auth.users au
  JOIN public.users u ON u.auth_uid = au.id
  JOIN public.tenant_login_policies p ON p.tenant_id = u.tenant_id
  WHERE au.email = lower(btrim(p_email))
    AND NOT au.is_sso_user;
$$;

REVOKE ALL ON FUNCTION public.login_lockout_account(text) FROM PUBLIC, anon, authenticated, service_role, prisma_app;

-- Whether the person holds RBP safeguard 3's three keys (rbp_admin_holder_count, for one person).
CREATE FUNCTION public.login_lockout_is_owner(p_tenant_id uuid, p_user_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.group_members gm
    JOIN public.users u
      ON u.tenant_id = gm.tenant_id AND u.id = gm.user_id
     AND u.status = 'ACTIVE' AND u.deleted_at IS NULL AND NOT u.is_anonymized
    JOIN public.permission_groups pg
      ON pg.tenant_id = gm.tenant_id AND pg.id = gm.group_id AND pg.deleted_at IS NULL
     AND (pg.kind = 'static' OR pg.is_system)
    JOIN public.role_grants rg
      ON rg.tenant_id = gm.tenant_id AND rg.granted_group_id = gm.group_id AND rg.deleted_at IS NULL
    JOIN public.permission_roles pr
      ON pr.tenant_id = rg.tenant_id AND pr.id = rg.role_id AND pr.deleted_at IS NULL
    JOIN public.role_permissions rp
      ON rp.tenant_id = rg.tenant_id AND rp.role_id = rg.role_id AND rp.deleted_at IS NULL
    WHERE gm.tenant_id = p_tenant_id AND gm.user_id = p_user_id AND gm.deleted_at IS NULL
      AND (rp.permission_key, rp.action) IN (
        ('admin_center.access', 'view'::public.rbp_action),
        ('admin.manage_roles', 'edit'::public.rbp_action),
        ('admin.manage_tenant', 'edit'::public.rbp_action))
    GROUP BY gm.user_id
    HAVING count(DISTINCT rp.permission_key) = 3
  );
$$;

REVOKE ALL ON FUNCTION public.login_lockout_is_owner(uuid, uuid) FROM PUBLIC, anon, authenticated, service_role, prisma_app;

-- ─── 4. The functions the sign-in calls ──────────────────────────────────────

CREATE FUNCTION public.login_locked(p_email text, p_ip_hash text)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.login_lockout_account(p_email) a
    WHERE a.threshold IS NOT NULL
      AND (
        EXISTS (
          SELECT 1 FROM public.account_login_failures f
          WHERE f.user_id = a.user_id AND f.ip_hash = p_ip_hash AND f.locked_until > now()
        )
        OR (
          EXISTS (
            SELECT 1 FROM public.account_security_states s
            WHERE s.user_id = a.user_id AND s.locked_until > now()
          )
          AND NOT public.login_lockout_is_owner(a.tenant_id, a.user_id)
        )
      )
  );
$$;

REVOKE ALL ON FUNCTION public.login_locked(text, text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.login_locked(text, text) TO prisma_app;

CREATE FUNCTION public.record_login_failure(p_email text, p_ip_hash text)
RETURNS TABLE (notify_tenant_id uuid, locked_minutes smallint)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_account record;
  v_owner boolean;
  v_ip public.account_login_failures%ROWTYPE;
  v_state public.account_security_states%ROWTYPE;
  v_now timestamptz := now();
  v_window interval := interval '15 minutes';
  v_last smallint;
  v_failures smallint;
  v_since timestamptz;
  v_step smallint;
  v_until timestamptz;
  v_scope text;
  v_minutes smallint;
BEGIN
  SELECT * INTO v_account FROM public.login_lockout_account(p_email);
  IF NOT FOUND OR v_account.threshold IS NULL THEN
    RETURN;
  END IF;
  v_owner := public.login_lockout_is_owner(v_account.tenant_id, v_account.user_id);
  v_last := v_account.steps[pg_catalog.array_upper(v_account.steps, 1)];

  -- While the whole account is locked an attempt counts nowhere, so it adds no row for a new address either:
  -- X-Forwarded-For comes from the client (D28), and each address sent would otherwise keep one.
  IF NOT v_owner AND EXISTS (
    SELECT 1 FROM public.account_security_states s
    WHERE s.user_id = v_account.user_id AND s.locked_until > v_now
  ) THEN
    RETURN;
  END IF;

  -- A row idle for a day holds no lock (the longest lasts 60 minutes) and its step starts again: it goes,
  -- so addresses sent once do not pile up (rate_limit_consume prunes its windows the same way, D28).
  DELETE FROM public.account_login_failures
  WHERE user_id = v_account.user_id AND last_failure_at < v_now - interval '1 day';

  -- Inserted or updated, the row is locked by this one statement: another failure pruning it in between
  -- waits for this transaction instead of leaving nothing to read.
  INSERT INTO public.account_login_failures AS f (user_id, tenant_id, ip_hash, last_failure_at)
  VALUES (v_account.user_id, v_account.tenant_id, p_ip_hash, v_now)
  ON CONFLICT (user_id, ip_hash) DO UPDATE SET last_failure_at = f.last_failure_at
  RETURNING * INTO STRICT v_ip;

  INSERT INTO public.account_security_states (user_id, tenant_id)
  VALUES (v_account.user_id, v_account.tenant_id)
  ON CONFLICT (user_id) DO NOTHING;
  SELECT * INTO STRICT v_state FROM public.account_security_states
  WHERE user_id = v_account.user_id
  FOR UPDATE;

  -- An attempt during a lock is not counted.
  IF v_ip.locked_until > v_now OR (v_state.locked_until > v_now AND NOT v_owner) THEN
    UPDATE public.account_login_failures SET last_failure_at = v_now
    WHERE user_id = v_account.user_id AND ip_hash = p_ip_hash;
    RETURN;
  END IF;

  -- This IP.
  IF v_ip.window_started_at IS NULL OR v_ip.window_started_at <= v_now - v_window THEN
    v_failures := 1;
    v_since := v_now;
  ELSE
    v_failures := v_ip.failures + 1;
    v_since := v_ip.window_started_at;
  END IF;
  v_step := v_ip.lock_step;
  v_until := NULL;
  IF v_failures >= v_account.threshold THEN
    v_step := least(v_ip.lock_step + 1, pg_catalog.cardinality(v_account.steps));
    v_minutes := v_account.steps[pg_catalog.array_lower(v_account.steps, 1) + v_step - 1];
    v_until := v_now + pg_catalog.make_interval(mins => v_minutes);
    v_failures := 0;
    v_since := NULL;
    v_scope := 'ip';
  END IF;
  UPDATE public.account_login_failures
     SET failures = v_failures, window_started_at = v_since, lock_step = v_step,
         locked_until = v_until, last_failure_at = v_now
   WHERE user_id = v_account.user_id AND ip_hash = p_ip_hash;

  -- Every IP: never for an Owner, so no account-wide count is kept for one.
  IF NOT v_owner THEN
    IF v_state.login_failures_since IS NULL OR v_state.login_failures_since <= v_now - v_window THEN
      v_failures := 1;
      v_since := v_now;
    ELSE
      v_failures := v_state.login_failures + 1;
      v_since := v_state.login_failures_since;
    END IF;
    v_until := NULL;
    IF v_failures >= 3 * v_account.threshold THEN
      -- If this IP's lock started too, the longer of the two is what this address now waits.
      v_minutes := greatest(coalesce(v_minutes, 0), least(15, v_last));
      v_until := v_now + pg_catalog.make_interval(mins => least(15, v_last));
      v_failures := 0;
      v_since := NULL;
      v_scope := 'account';
    END IF;
    UPDATE public.account_security_states
       SET login_failures = v_failures, login_failures_since = v_since,
           locked_until = coalesce(v_until, locked_until), updated_at = v_now
     WHERE user_id = v_account.user_id;
  END IF;

  IF v_scope IS NULL THEN
    RETURN;
  END IF;

  INSERT INTO public.audit_logs (tenant_id, user_id, actor_kind, action, entity, entity_id, diff)
  VALUES (v_account.tenant_id, NULL, 'platform', 'ACCOUNT_LOCKED', 'user', v_account.user_id::text,
          pg_catalog.jsonb_build_object('scope', v_scope, 'minutes', v_minutes));

  -- The person is warned once in 24 h, however many locks.
  IF v_state.lock_notified_at IS NOT NULL AND v_state.lock_notified_at > v_now - interval '1 day' THEN
    RETURN;
  END IF;
  UPDATE public.account_security_states SET lock_notified_at = v_now WHERE user_id = v_account.user_id;
  notify_tenant_id := v_account.tenant_id;
  locked_minutes := v_minutes;
  RETURN NEXT;
END;
$$;

REVOKE ALL ON FUNCTION public.record_login_failure(text, text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.record_login_failure(text, text) TO prisma_app;

CREATE FUNCTION public.record_login_success(p_email text, p_ip_hash text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_account record;
BEGIN
  SELECT * INTO v_account FROM public.login_lockout_account(p_email);
  IF NOT FOUND THEN
    RETURN;
  END IF;
  -- Only what there is to reset: a sign-in with nothing counted writes nothing.
  UPDATE public.account_login_failures
     SET failures = 0, window_started_at = NULL, lock_step = 0, locked_until = NULL
   WHERE user_id = v_account.user_id AND ip_hash = p_ip_hash
     AND (failures <> 0 OR lock_step <> 0 OR locked_until IS NOT NULL);
  UPDATE public.account_security_states
     SET login_failures = 0, login_failures_since = NULL, updated_at = now()
   WHERE user_id = v_account.user_id
     AND (login_failures <> 0 OR login_failures_since IS NOT NULL);
END;
$$;

REVOKE ALL ON FUNCTION public.record_login_success(text, text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.record_login_success(text, text) TO prisma_app;

-- ─── 5. «Cuentas de usuario» ─────────────────────────────────────────────────

CREATE FUNCTION public.locked_accounts()
RETURNS TABLE (
  user_id uuid,
  first_name text,
  last_name text,
  employee_id text,
  account_locked_until timestamptz,
  ip_locked_until timestamptz,
  ip_locks integer
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant_id uuid := public.requesting_tenant_id();
BEGIN
  IF v_tenant_id IS NULL
     OR public.current_app_user_id() IS NULL
     OR NOT public.requesting_aal2()
     OR NOT (public.rbp_has_permission('admin.manage_user_accounts', 'view'::public.rbp_action)
             OR public.rbp_has_permission('admin.manage_user_accounts', 'edit'::public.rbp_action)) THEN
    RAISE EXCEPTION 'D68: the locked accounts need admin.manage_user_accounts at AAL2'
      USING ERRCODE = '42501';
  END IF;

  -- With the tenant's lockout off no lock applies (login_locked), so none is listed.
  IF NOT EXISTS (
    SELECT 1 FROM public.tenant_login_policies p
    WHERE p.tenant_id = v_tenant_id AND p.lockout_threshold IS NOT NULL
  ) THEN
    RETURN;
  END IF;

  -- From the locks, not from every user of the tenant: the Owner check runs on the locked accounts alone.
  RETURN QUERY
  WITH ip AS (
    SELECT f.user_id, max(f.locked_until) AS until, count(*)::integer AS n
    FROM public.account_login_failures f
    WHERE f.tenant_id = v_tenant_id AND f.locked_until > now()
    GROUP BY f.user_id
  ), account AS (
    SELECT s.user_id, s.locked_until
    FROM public.account_security_states s
    WHERE s.tenant_id = v_tenant_id AND s.locked_until > now()
      AND NOT public.login_lockout_is_owner(v_tenant_id, s.user_id)
  )
  SELECT u.id, u.first_name::text, u.last_name::text, u.employee_id::text,
         account.locked_until, ip.until, coalesce(ip.n, 0)
  FROM (SELECT ip.user_id FROM ip UNION SELECT account.user_id FROM account) l
  JOIN public.users u ON u.id = l.user_id AND u.tenant_id = v_tenant_id
  LEFT JOIN account ON account.user_id = l.user_id
  LEFT JOIN ip ON ip.user_id = l.user_id
  ORDER BY u.last_name, u.first_name, u.id;
END;
$$;

REVOKE ALL ON FUNCTION public.locked_accounts() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.locked_accounts() TO prisma_app;

CREATE FUNCTION public.unlock_account(p_user_id uuid, p_ip inet, p_user_agent text)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant_id uuid := public.requesting_tenant_id();
  v_account boolean;
  v_addresses integer;
BEGIN
  -- An account of another tenant, or none, is refused as a missing key is: the answer tells nothing of
  -- other tenants.
  IF v_tenant_id IS NULL
     OR public.current_app_user_id() IS NULL
     OR NOT public.requesting_aal2()
     OR NOT public.rbp_has_permission('admin.manage_user_accounts', 'edit'::public.rbp_action)
     OR NOT EXISTS (SELECT 1 FROM public.users u WHERE u.tenant_id = v_tenant_id AND u.id = p_user_id) THEN
    RAISE EXCEPTION 'D68: unlocking an account needs admin.manage_user_accounts (edit) at AAL2, in its tenant'
      USING ERRCODE = '42501';
  END IF;

  -- What was locked, for the audit entry; an Owner's account-wide lock never applied.
  SELECT EXISTS (
           SELECT 1 FROM public.account_security_states s
           WHERE s.user_id = p_user_id AND s.locked_until > now()
         ) AND NOT public.login_lockout_is_owner(v_tenant_id, p_user_id),
         (SELECT count(*)::integer FROM public.account_login_failures f
           WHERE f.user_id = p_user_id AND f.locked_until > now())
  INTO v_account, v_addresses;

  -- Nothing locked: nothing changes and nothing is audited.
  IF NOT v_account AND v_addresses = 0 THEN
    RETURN false;
  END IF;

  UPDATE public.account_login_failures
     SET failures = 0, window_started_at = NULL, lock_step = 0, locked_until = NULL
   WHERE tenant_id = v_tenant_id AND user_id = p_user_id
     AND (failures <> 0 OR lock_step <> 0 OR locked_until IS NOT NULL);
  UPDATE public.account_security_states
     SET login_failures = 0, login_failures_since = NULL, locked_until = NULL, updated_at = now()
   WHERE tenant_id = v_tenant_id AND user_id = p_user_id
     AND (login_failures <> 0 OR login_failures_since IS NOT NULL OR locked_until IS NOT NULL);

  -- The tenant and the actor come from the session's claims (write_audit_log), never from the caller.
  PERFORM public.write_audit_log(NULL, NULL, 'ACCOUNT_UNLOCKED', 'user', p_user_id::text,
    pg_catalog.jsonb_build_object('account', v_account, 'addresses', v_addresses), p_ip, p_user_agent);
  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.unlock_account(uuid, inet, text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.unlock_account(uuid, inet, text) TO prisma_app;

-- ─── 6. The platform's ACCOUNT_LOCKED (D64) ──────────────────────────────────

CREATE OR REPLACE FUNCTION public.audit_logs_actor_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF NEW.actor_kind = 'platform'
     AND NOT public.rbp_writer_is_platform()
     -- D68 (PR 6d-1): record_login_failure() runs as its owner, postgres, which no app role can become.
     AND NOT (TG_OP = 'INSERT' AND NEW.action = 'ACCOUNT_LOCKED' AND NEW.entity = 'user' AND current_user = 'postgres') THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'audit.platform_actor_only';
  END IF;
  RETURN NEW;
END;
$$;

-- ─── 7. The proof ────────────────────────────────────────────────────────────

DO $$
DECLARE
  v_problem text;
  v_count integer;
BEGIN
  -- RLS on, forced, and the one policy, restrictive and closed.
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_class c
    WHERE c.oid = 'public.account_login_failures'::regclass AND c.relrowsecurity AND c.relforcerowsecurity
  ) THEN
    RAISE EXCEPTION 'D68 (6d-1): account_login_failures without ENABLE and FORCE ROW LEVEL SECURITY';
  END IF;
  SELECT string_agg(p.polname || CASE WHEN p.polpermissive THEN ' (permissive)' ELSE '' END, ', ')
  INTO v_problem
  FROM pg_catalog.pg_policy p
  WHERE p.polrelid = 'public.account_login_failures'::regclass
    AND (p.polpermissive OR p.polname <> 'account_login_failures_no_direct_access');
  IF v_problem IS NOT NULL THEN
    RAISE EXCEPTION 'D68 (6d-1): unexpected policies on account_login_failures: %', v_problem;
  END IF;

  -- No role but service_role (SELECT) holds a privilege on either table, on the table or on a column.
  SELECT string_agg(DISTINCT r.role || ' ' || p.priv || ' ' || t.tab, '; ')
  INTO v_problem
  FROM (VALUES ('anon'), ('authenticated'), ('service_role'), ('prisma_app'), ('supabase_auth_admin'),
               ('worker_app'), ('email_enqueuer')) AS r (role)
  CROSS JOIN (VALUES ('SELECT'), ('INSERT'), ('UPDATE'), ('DELETE')) AS p (priv)
  CROSS JOIN (VALUES ('public.account_login_failures'), ('public.account_security_states')) AS t (tab)
  WHERE NOT (r.role = 'service_role' AND p.priv = 'SELECT')
    AND (has_table_privilege(r.role, t.tab, p.priv)
         OR (p.priv <> 'DELETE' AND has_any_column_privilege(r.role, t.tab, p.priv)));
  IF v_problem IS NOT NULL THEN
    RAISE EXCEPTION 'D68 (6d-1): unexpected privileges on the lockout tables: %', v_problem;
  END IF;
  SELECT string_agg(g.privilege_type || ' ' || g.table_name, '; ')
  INTO v_problem
  FROM information_schema.role_table_grants g
  WHERE g.table_schema = 'public' AND g.grantee = 'PUBLIC'
    AND g.table_name IN ('account_login_failures', 'account_security_states');
  IF v_problem IS NOT NULL THEN
    RAISE EXCEPTION 'D68 (6d-1): PUBLIC holds privileges on the lockout tables: %', v_problem;
  END IF;

  -- The seven functions exist once each: SECURITY DEFINER, owned by postgres, empty search_path; the two
  -- helpers executable by no role, the five others by prisma_app alone.
  SELECT count(*)::integer INTO v_count
  FROM pg_catalog.pg_proc p
  WHERE p.pronamespace = 'public'::regnamespace
    AND p.proname IN ('login_lockout_account', 'login_lockout_is_owner', 'login_locked', 'record_login_failure',
                      'record_login_success', 'locked_accounts', 'unlock_account');
  IF v_count <> 7 THEN
    RAISE EXCEPTION 'D68 (6d-1): % functions named as those of the lockout, not 7', v_count;
  END IF;

  SELECT string_agg(f.proname || ': ' || f.problem, '; ')
  INTO v_problem
  FROM (
    SELECT p.proname,
           CASE
             WHEN NOT p.prosecdef THEN 'not SECURITY DEFINER'
             WHEN pg_catalog.pg_get_userbyid(p.proowner) <> 'postgres' THEN 'not owned by postgres'
             WHEN p.proconfig IS DISTINCT FROM ARRAY['search_path=""'] THEN 'search_path is not empty'
             WHEN has_function_privilege('anon', p.oid, 'EXECUTE')
               OR has_function_privilege('authenticated', p.oid, 'EXECUTE')
               OR has_function_privilege('service_role', p.oid, 'EXECUTE')
               OR has_function_privilege('worker_app', p.oid, 'EXECUTE')
               OR has_function_privilege('email_enqueuer', p.oid, 'EXECUTE')
               OR has_function_privilege('supabase_auth_admin', p.oid, 'EXECUTE') THEN 'executable by another role'
             WHEN p.proname LIKE 'login_lockout_%' AND has_function_privilege('prisma_app', p.oid, 'EXECUTE')
               THEN 'a helper executable by prisma_app'
             WHEN p.proname NOT LIKE 'login_lockout_%' AND NOT has_function_privilege('prisma_app', p.oid, 'EXECUTE')
               THEN 'not executable by prisma_app'
           END AS problem
    FROM pg_catalog.pg_proc p
    WHERE p.pronamespace = 'public'::regnamespace
      AND p.proname IN ('login_lockout_account', 'login_lockout_is_owner', 'login_locked', 'record_login_failure',
                        'record_login_success', 'locked_accounts', 'unlock_account')
  ) f
  WHERE f.problem IS NOT NULL;
  IF v_problem IS NOT NULL THEN
    RAISE EXCEPTION 'D68 (6d-1): lockout functions: %', v_problem;
  END IF;
END;
$$;

-- D68 (Phase 11 PR 6b-1, item 4): the two tables of the password, MFA and
-- login policy.
--
-- tenant_login_policies: one row per tenant. It holds the settings of items 4
-- (password), 5 (MFA), 6 (sign-in identifier, PR 6c) and 7 (lockout and
-- self-service reset, PR 6d), so the whole «Password & Login Policy» is one
-- row under one key. The row may only add to the platform's floor
-- (supabase/config.toml: 8 characters with lower case, upper case and digits).
--
-- account_security_states: one row per account, the state the hook reads
-- (item 4's refusals and, from PR 6b-2, the required change).
--
-- Who reads and writes them in 6b-1:
-- - The hook (custom_access_token_hook, SECURITY DEFINER, owned by postgres)
--   reads both with no grant, as it already reads users, tenants and the RBP
--   tables. supabase_auth_admin gets no privilege on either table.
-- - No app role reads or writes them yet. PR 6b-3 adds the key
--   admin.manage_login_policy with its screen, and with it the SELECT (view)
--   and UPDATE by column (edit and AAL2, prisma_app only) of
--   tenant_login_policies. account_security_states never gets a grant for an
--   app role (only service_role's read, below): its writers are SECURITY
--   DEFINER functions only prisma_app runs, and the trigger of 20261223000200.
-- - prisma_app runs login_policy_lockout_steps_valid(): Postgres checks EXECUTE
--   on a CHECK's function against the role that writes the row, and every
--   UPDATE of 6b-3 rechecks it, whatever column it changes.
-- - service_role (the platform's server) reads both, as it reads every tenant
--   table; it writes neither.
-- - Nobody deletes a row (RESTRICTIVE USING (false)).
--
-- The backfill keeps today's behavior: length 8, no symbol, no expiry, MFA for
-- administrators, sign-in by email, self-service reset on. The lockout follows
-- decision 13 (on, with the proposed values): 5 attempts, steps 1, 5 and 15
-- minutes. The lockout counters are not created here: item 7a counts per
-- account and client IP, which one row per account cannot hold, so PR 6d
-- designs them with record_login_failure() (the open question of PR 6b-1).

-- ─── The lockout steps: 1 to 5 increasing steps of 1 to 60 minutes ──────────
CREATE FUNCTION public.login_policy_lockout_steps_valid(p_steps smallint[])
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT p_steps IS NOT NULL
     AND pg_catalog.array_ndims(p_steps) = 1
     AND pg_catalog.cardinality(p_steps) BETWEEN 1 AND 5
     AND NOT EXISTS (
       SELECT 1
       FROM pg_catalog.unnest(p_steps) WITH ORDINALITY AS s (minutes, n)
       WHERE s.minutes IS NULL
          OR s.minutes NOT BETWEEN 1 AND 60
          OR (s.n > 1 AND s.minutes <= p_steps[s.n - 1])
     );
$$;

REVOKE ALL ON FUNCTION public.login_policy_lockout_steps_valid(smallint[]) FROM PUBLIC, anon, authenticated, service_role;
-- The CHECK below calls it with the writer's privileges: prisma_app's UPDATE
-- (PR 6b-3, edit and AAL2) needs it. It only reads its argument.
GRANT EXECUTE ON FUNCTION public.login_policy_lockout_steps_valid(smallint[]) TO prisma_app;

-- ─── tenant_login_policies ──────────────────────────────────────────────────
CREATE TABLE public.tenant_login_policies (
  -- Leaves only with its tenant, like the other tenant-scoped tables.
  tenant_id uuid PRIMARY KEY REFERENCES public.tenants (id) ON DELETE CASCADE,
  -- Item 4: a minimum of 8 (the floor) to 64 characters (D68). Auth hashes
  -- with bcrypt, which reads only the first 72 bytes: the cap keeps a minimum
  -- that an ASCII password meets within them. A password may be longer, and
  -- bytes past 72 are not hashed; the cap does not change that.
  password_min_length smallint NOT NULL DEFAULT 8
    CONSTRAINT tenant_login_policies_min_length CHECK (password_min_length BETWEEN 8 AND 64),
  password_require_symbol boolean NOT NULL DEFAULT false,
  password_max_age_days smallint
    CONSTRAINT tenant_login_policies_max_age CHECK (password_max_age_days IS NULL OR password_max_age_days BETWEEN 30 AND 365),
  -- The date expiry counts from for an account with no recorded change. The
  -- database sets it (tenant_login_policies_started_at below), never a writer.
  policy_started_at timestamptz,
  -- Item 5.
  mfa_required_for text NOT NULL DEFAULT 'admins'
    CONSTRAINT tenant_login_policies_mfa_required_for CHECK (mfa_required_for IN ('admins', 'everyone')),
  -- Item 6 (PR 6c).
  login_identifier text NOT NULL DEFAULT 'email'
    CONSTRAINT tenant_login_policies_login_identifier CHECK (login_identifier IN ('email', 'employee_id', 'both')),
  -- Item 7 (PR 6d). NULL turns the lockout off.
  lockout_threshold smallint DEFAULT 5
    CONSTRAINT tenant_login_policies_lockout_threshold CHECK (lockout_threshold IS NULL OR lockout_threshold BETWEEN 3 AND 20),
  lockout_steps_minutes smallint[] NOT NULL DEFAULT '{1,5,15}'
    CONSTRAINT tenant_login_policies_lockout_steps CHECK (public.login_policy_lockout_steps_valid(lockout_steps_minutes)),
  self_service_reset_enabled boolean NOT NULL DEFAULT true,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid,
  CONSTRAINT tenant_login_policies_updated_by_fkey
    FOREIGN KEY (tenant_id, updated_by) REFERENCES public.users (tenant_id, id),
  CONSTRAINT tenant_login_policies_started_with_expiry
    CHECK ((password_max_age_days IS NULL) = (policy_started_at IS NULL))
);

-- Unique by construction (tenant_id is the key). It indexes the foreign key and
-- lets prisma db pull read the relation as the one-to-one it is.
ALTER TABLE public.tenant_login_policies
  ADD CONSTRAINT tenant_login_policies_tenant_updated_by_key UNIQUE (tenant_id, updated_by);

-- policy_started_at is now() whenever password_max_age_days goes from NULL to a
-- value, and NULL while expiry is off; any value a writer sends is replaced.
-- So turning expiry on a year after the backfill does not expire everyone at
-- once, and the transport (which leaves the column out) cannot carry DEV's date
-- into PRD. updated_at is the database's own clock as well.
CREATE FUNCTION public.tenant_login_policies_started_at()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF NEW.password_max_age_days IS NULL THEN
    NEW.policy_started_at := NULL;
  ELSIF TG_OP = 'INSERT' OR OLD.password_max_age_days IS NULL THEN
    NEW.policy_started_at := pg_catalog.now();
  ELSE
    NEW.policy_started_at := OLD.policy_started_at;
  END IF;
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.tenant_login_policies_started_at() FROM PUBLIC, anon, authenticated, service_role;

CREATE TRIGGER tenant_login_policies_started_at
  BEFORE INSERT OR UPDATE ON public.tenant_login_policies
  FOR EACH ROW EXECUTE FUNCTION public.tenant_login_policies_started_at();

ALTER TABLE public.tenant_login_policies ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tenant_login_policies FORCE ROW LEVEL SECURITY;

REVOKE ALL ON public.tenant_login_policies FROM PUBLIC, anon, authenticated, service_role, prisma_app;
GRANT SELECT ON public.tenant_login_policies TO service_role;

CREATE POLICY tenant_login_policies_no_delete ON public.tenant_login_policies
  AS RESTRICTIVE FOR DELETE TO PUBLIC USING (false);

-- ─── account_security_states ────────────────────────────────────────────────
CREATE TABLE public.account_security_states (
  user_id uuid PRIMARY KEY,
  -- Leaves only with its tenant; the account foreign key below is checked at
  -- the end of that same statement, once the tenant's users are gone too.
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  password_changed_at timestamptz,
  must_change_password boolean NOT NULL DEFAULT false,
  must_change_reason text
    CONSTRAINT account_security_states_reason CHECK (must_change_reason IN ('reset', 'expired', 'policy', 'requested')),
  temporary_password_expires_at timestamptz,
  hr_recovery_pending_until timestamptz,
  reset_link_sent_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  -- The account belongs to the row's tenant.
  CONSTRAINT account_security_states_user_fkey
    FOREIGN KEY (tenant_id, user_id) REFERENCES public.users (tenant_id, id),
  -- A required change always says why, and a reason never outlives it.
  CONSTRAINT account_security_states_reason_with_flag
    CHECK (must_change_password = (must_change_reason IS NOT NULL))
);

-- Unique by construction (user_id is the key); same reason as above.
ALTER TABLE public.account_security_states
  ADD CONSTRAINT account_security_states_tenant_user_key UNIQUE (tenant_id, user_id);

ALTER TABLE public.account_security_states ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.account_security_states FORCE ROW LEVEL SECURITY;

REVOKE ALL ON public.account_security_states FROM PUBLIC, anon, authenticated, service_role, prisma_app;
GRANT SELECT ON public.account_security_states TO service_role;

-- No grant for an app role (service_role only reads, and bypasses RLS) and no
-- permissive policy: written only through its SECURITY DEFINER functions and
-- the trigger of 20261223000200. The policy states it for every command, as
-- rate_limits does (D25).
CREATE POLICY account_security_states_no_direct_access ON public.account_security_states
  AS RESTRICTIVE FOR ALL TO PUBLIC USING (false) WITH CHECK (false);

-- ─── Backfill: one row per tenant, with today's behavior ────────────────────
-- backfill:begin
INSERT INTO public.tenant_login_policies (tenant_id)
SELECT t.id FROM public.tenants t
ON CONFLICT (tenant_id) DO NOTHING;
-- backfill:end

-- ─── The proof ───────────────────────────────────────────────────────────────
DO $$
DECLARE
  v_missing text;
  v_role text;
BEGIN
  SELECT string_agg(t.id::text, ', ') INTO v_missing
  FROM public.tenants t
  WHERE NOT EXISTS (SELECT 1 FROM public.tenant_login_policies p WHERE p.tenant_id = t.id);
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION 'D68: tenants without a login policy: %', v_missing;
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.tenant_login_policies
    WHERE password_min_length <> 8 OR password_require_symbol OR password_max_age_days IS NOT NULL
       OR mfa_required_for <> 'admins' OR login_identifier <> 'email' OR NOT self_service_reset_enabled
       OR lockout_threshold IS DISTINCT FROM 5 OR lockout_steps_minutes <> '{1,5,15}'
  ) THEN
    RAISE EXCEPTION 'D68: the backfill does not keep today''s behavior';
  END IF;

  SELECT string_agg(DISTINCT g.grantee || ' ' || g.privilege_type || ' ' || g.table_name, '; ') INTO v_role
  FROM information_schema.role_table_grants g
  WHERE g.table_schema = 'public'
    AND g.table_name IN ('tenant_login_policies', 'account_security_states')
    AND g.grantee IN ('PUBLIC', 'anon', 'authenticated', 'service_role', 'prisma_app', 'supabase_auth_admin',
                      'worker_app', 'email_enqueuer')
    AND NOT (g.grantee = 'service_role' AND g.privilege_type = 'SELECT');
  IF v_role IS NOT NULL THEN
    RAISE EXCEPTION 'D68: unexpected privileges on the login policy tables: %', v_role;
  END IF;
END;
$$;

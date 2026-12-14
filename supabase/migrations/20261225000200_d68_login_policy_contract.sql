-- D68 (Phase 11 PR 6b-3, items 4 and 5, decisions 6, 11 and 17): the
-- administrator's side of tenant_login_policies. 6b-1 left the table readable
-- by service_role only among the API and app roles (the hook reads it as its
-- owner, postgres); this file opens it to prisma_app only, for «Contraseña e
-- inicio de sesión»:
--
-- 1. prisma_app reads the tenant's row with admin.manage_login_policy (view or
--    edit), and updates five columns only, with the key (edit) and AAL2: the
--    password rules of item 4 (password_min_length, password_require_symbol,
--    password_max_age_days), who must use MFA (item 5, mfa_required_for) and
--    updated_by, which must be the caller (the trigger of 20261223000100 sets
--    updated_at and policy_started_at, never updated_by). anon and
--    authenticated keep no privilege: the Data API still refuses the table,
--    whatever the token. One permissive SELECT and one permissive UPDATE policy
--    (D25). No INSERT (the platform writes the row in createTenant and the
--    backfill) and no DELETE for anyone (the RESTRICTIVE policy of 6b-1).
--    The sign-in, «Olvidé mi contraseña» (6d), the lockout (6d) and sign-in by
--    employee number (6c) are not written here: their columns stay
--    unwritable until their pull requests.
--
-- 2. Two counts for the confirmations of the screen, read before anything is
--    written. Each is SECURITY DEFINER with an empty search_path, only
--    prisma_app executes it, and it refuses (42501) a caller without the key
--    (edit), at AAL1 or without a tenant in the claims, like
--    request_password_change_all() (20261224000100). For a suspended tenant,
--    read live, each answers 0.
--    - login_policy_password_change_reach(): how many accounts
--      request_password_change_all() would mark now: the same active accounts
--      of the caller's tenant, except the caller's own and those whose change
--      is already pending. A test pins that both agree.
--    - login_policy_accounts_without_mfa(): how many active accounts of the
--      caller's tenant have no verified factor in auth.mfa_factors; with MFA
--      for everyone (decision 11) each of them is sent to /mfa/enroll from its
--      next token.
--
-- 3. The proof at the end fails the migration if RLS is off, another policy is
--    left, a role holds a privilege it should not or prisma_app lacks one of
--    its own, account_security_states gained a grant, or the functions or the
--    hook's grants differ.
--
-- The key the policies ask for was seeded by 20261225000100, before this file.

-- ─── 1. Row level security and privileges ──────────────────────────────────

GRANT SELECT ON public.tenant_login_policies TO prisma_app;
GRANT UPDATE (password_min_length, password_require_symbol, password_max_age_days, mfa_required_for, updated_by)
  ON public.tenant_login_policies TO prisma_app;

CREATE POLICY tenant_login_policies_select ON public.tenant_login_policies FOR SELECT TO prisma_app
  USING (
    tenant_id = (SELECT public.requesting_tenant_id())
    AND ((SELECT public.rbp_has_permission('admin.manage_login_policy', 'view'))
         OR (SELECT public.rbp_has_permission('admin.manage_login_policy', 'edit')))
  );

CREATE POLICY tenant_login_policies_update ON public.tenant_login_policies FOR UPDATE TO prisma_app
  USING (
    tenant_id = (SELECT public.requesting_tenant_id())
    AND (SELECT public.rbp_has_permission('admin.manage_login_policy', 'edit'))
    AND (SELECT public.requesting_aal2())
  )
  WITH CHECK (
    tenant_id = (SELECT public.requesting_tenant_id())
    AND (SELECT public.rbp_has_permission('admin.manage_login_policy', 'edit'))
    AND (SELECT public.requesting_aal2())
    AND updated_by = (SELECT public.current_app_user_id())
  );

-- ─── 2. The counts of the confirmations ─────────────────────────────────────

CREATE FUNCTION public.login_policy_password_change_reach()
RETURNS integer
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant_id uuid := public.requesting_tenant_id();
  v_caller    uuid := public.current_app_user_id();
  v_reach     integer;
BEGIN
  IF v_tenant_id IS NULL
     OR v_caller IS NULL
     OR NOT public.requesting_aal2()
     OR NOT public.rbp_has_permission('admin.manage_login_policy', 'edit'::public.rbp_action) THEN
    RAISE EXCEPTION 'D68: the reach of a password change for everyone needs admin.manage_login_policy (edit) at AAL2'
      USING ERRCODE = '42501';
  END IF;
  IF EXISTS (SELECT 1 FROM public.tenants t WHERE t.id = v_tenant_id AND t.suspended_at IS NOT NULL) THEN
    RETURN 0;
  END IF;

  -- The accounts of request_password_change_all() (20261224000100), less those it would leave as they are.
  SELECT count(*)::integer INTO v_reach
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
    AND NOT EXISTS (
      SELECT 1 FROM public.account_security_states s
      WHERE s.user_id = u.id AND s.must_change_password
    );
  RETURN v_reach;
END;
$$;

REVOKE ALL ON FUNCTION public.login_policy_password_change_reach() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.login_policy_password_change_reach() TO prisma_app;

CREATE FUNCTION public.login_policy_accounts_without_mfa()
RETURNS integer
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant_id uuid := public.requesting_tenant_id();
  v_caller    uuid := public.current_app_user_id();
  v_without   integer;
BEGIN
  IF v_tenant_id IS NULL
     OR v_caller IS NULL
     OR NOT public.requesting_aal2()
     OR NOT public.rbp_has_permission('admin.manage_login_policy', 'edit'::public.rbp_action) THEN
    RAISE EXCEPTION 'D68: the accounts without MFA need admin.manage_login_policy (edit) at AAL2'
      USING ERRCODE = '42501';
  END IF;
  IF EXISTS (SELECT 1 FROM public.tenants t WHERE t.id = v_tenant_id AND t.suspended_at IS NOT NULL) THEN
    RETURN 0;
  END IF;

  -- Every active account of the tenant, the caller's included; an unverified factor is no factor.
  SELECT count(*)::integer INTO v_without
  FROM public.users u
  JOIN public.user_tenant_memberships m
    ON m.user_id = u.auth_uid
   AND m.tenant_id = u.tenant_id
   AND m.is_active
  WHERE u.tenant_id = v_tenant_id
    AND u.deleted_at IS NULL
    AND NOT u.is_anonymized
    AND u.status NOT IN ('INACTIVE', 'TERMINATED')
    AND NOT EXISTS (
      SELECT 1 FROM auth.mfa_factors f
      WHERE f.user_id = u.auth_uid AND f.status = 'verified'::auth.factor_status
    );
  RETURN v_without;
END;
$$;

REVOKE ALL ON FUNCTION public.login_policy_accounts_without_mfa() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.login_policy_accounts_without_mfa() TO prisma_app;

-- ─── 3. The proof ────────────────────────────────────────────────────────────

DO $$
DECLARE
  v_policies text;
  v_privileges text;
  v_states text;
  v_functions text;
  v_count integer;
  v_hook text;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_class c
    WHERE c.oid = 'public.tenant_login_policies'::regclass AND c.relrowsecurity AND c.relforcerowsecurity
  ) THEN
    RAISE EXCEPTION 'D68: tenant_login_policies without ENABLE and FORCE ROW LEVEL SECURITY';
  END IF;

  -- Exactly the RESTRICTIVE no-delete of 6b-1 and the two policies above.
  SELECT string_agg(p.policyname || ' ' || p.permissive || ' ' || p.cmd, ', ' ORDER BY p.policyname)
  INTO v_policies
  FROM pg_policies p
  WHERE p.schemaname = 'public' AND p.tablename = 'tenant_login_policies';
  IF v_policies IS DISTINCT FROM
     'tenant_login_policies_no_delete RESTRICTIVE DELETE, tenant_login_policies_select PERMISSIVE SELECT, '
     || 'tenant_login_policies_update PERMISSIVE UPDATE' THEN
    RAISE EXCEPTION 'D68: unexpected policies on tenant_login_policies: %', v_policies;
  END IF;

  -- Table and column privileges of the app roles: prisma_app reads the row and updates the five columns; nobody
  -- else holds anything (service_role keeps its SELECT of 6b-1).
  SELECT string_agg(r.role || ' ' || r.priv, ', ')
  INTO v_privileges
  FROM (VALUES ('anon'), ('authenticated'), ('prisma_app'), ('service_role'), ('worker_app'), ('email_enqueuer'),
               ('supabase_auth_admin')) AS r0 (role)
  CROSS JOIN LATERAL (
    SELECT r0.role, p.priv
    FROM (VALUES ('SELECT'), ('INSERT'), ('UPDATE'), ('DELETE'), ('TRUNCATE'), ('REFERENCES'), ('TRIGGER')) AS p (priv)
    WHERE has_table_privilege(r0.role, 'public.tenant_login_policies', p.priv)
      AND NOT (r0.role IN ('prisma_app', 'service_role') AND p.priv = 'SELECT')
    UNION ALL
    SELECT r0.role, p.priv || ' (' || a.attname || ')'
    FROM pg_catalog.pg_attribute a
    CROSS JOIN (VALUES ('SELECT'), ('INSERT'), ('UPDATE'), ('REFERENCES')) AS p (priv)
    WHERE a.attrelid = 'public.tenant_login_policies'::regclass AND a.attnum > 0 AND NOT a.attisdropped
      AND has_column_privilege(r0.role, 'public.tenant_login_policies', a.attname, p.priv)
      AND NOT (r0.role IN ('prisma_app', 'service_role') AND p.priv = 'SELECT')
      AND NOT (r0.role = 'prisma_app' AND p.priv = 'UPDATE'
               AND a.attname IN ('password_min_length', 'password_require_symbol', 'password_max_age_days',
                                 'mfa_required_for', 'updated_by'))
  ) AS r;
  IF v_privileges IS NOT NULL THEN
    RAISE EXCEPTION 'D68: privileges on tenant_login_policies that no app role may hold: %', v_privileges;
  END IF;

  -- And prisma_app holds its own: the row's SELECT and the UPDATE of each of the five columns.
  SELECT string_agg(g.priv, ', ')
  INTO v_privileges
  FROM (
    SELECT 'SELECT' AS priv WHERE NOT has_table_privilege('prisma_app', 'public.tenant_login_policies', 'SELECT')
    UNION ALL
    SELECT 'UPDATE (' || c.col || ')'
    FROM (VALUES ('password_min_length'), ('password_require_symbol'), ('password_max_age_days'),
                 ('mfa_required_for'), ('updated_by')) AS c (col)
    WHERE NOT has_column_privilege('prisma_app', 'public.tenant_login_policies', c.col, 'UPDATE')
  ) AS g;
  IF v_privileges IS NOT NULL THEN
    RAISE EXCEPTION 'D68: prisma_app lacks on tenant_login_policies: %', v_privileges;
  END IF;

  -- account_security_states is still reached only through its functions (6b-1, 6b-2).
  SELECT string_agg(r.role || ' ' || p.priv, ', ')
  INTO v_states
  FROM (VALUES ('anon'), ('authenticated'), ('prisma_app'), ('worker_app'), ('email_enqueuer'),
               ('supabase_auth_admin')) AS r (role)
  CROSS JOIN (VALUES ('SELECT'), ('INSERT'), ('UPDATE'), ('DELETE'), ('TRUNCATE')) AS p (priv)
  WHERE has_table_privilege(r.role, 'public.account_security_states', p.priv);
  IF v_states IS NOT NULL THEN
    RAISE EXCEPTION 'D68: account_security_states gained a grant: %', v_states;
  END IF;

  -- Both counts exist, once each: SECURITY DEFINER, owned by postgres, empty search_path, executed by prisma_app only.
  SELECT count(*)::integer
  INTO v_count
  FROM pg_catalog.pg_proc p
  WHERE p.pronamespace = 'public'::regnamespace
    AND p.proname IN ('login_policy_password_change_reach', 'login_policy_accounts_without_mfa');
  IF v_count <> 2 THEN
    RAISE EXCEPTION 'D68: % functions named as the counts of the login policy, not 2', v_count;
  END IF;

  SELECT string_agg(f.proname || ': ' || f.problem, '; ')
  INTO v_functions
  FROM (
    SELECT p.proname,
           CASE
             WHEN NOT p.prosecdef THEN 'not SECURITY DEFINER'
             WHEN pg_catalog.pg_get_userbyid(p.proowner) <> 'postgres' THEN 'not owned by postgres'
             WHEN p.proconfig IS DISTINCT FROM ARRAY['search_path=""'] THEN 'search_path is not empty'
             WHEN NOT has_function_privilege('prisma_app', p.oid, 'EXECUTE') THEN 'prisma_app cannot execute it'
             WHEN has_function_privilege('anon', p.oid, 'EXECUTE')
               OR has_function_privilege('authenticated', p.oid, 'EXECUTE')
               OR has_function_privilege('service_role', p.oid, 'EXECUTE')
               OR has_function_privilege('worker_app', p.oid, 'EXECUTE') THEN 'executable beyond prisma_app'
           END AS problem
    FROM pg_catalog.pg_proc p
    WHERE p.pronamespace = 'public'::regnamespace
      AND p.proname IN ('login_policy_password_change_reach', 'login_policy_accounts_without_mfa')
  ) AS f
  WHERE f.problem IS NOT NULL;
  IF v_functions IS NOT NULL THEN
    RAISE EXCEPTION 'D68: the counts of the login policy break their contract: %', v_functions;
  END IF;

  -- The hook's EXECUTE is unchanged: supabase_auth_admin (and its owner) only.
  SELECT string_agg(r.role, ', ')
  INTO v_hook
  FROM (VALUES ('anon'), ('authenticated'), ('prisma_app'), ('service_role'), ('worker_app')) AS r (role)
  WHERE has_function_privilege(r.role, 'public.custom_access_token_hook(jsonb)', 'EXECUTE');
  IF v_hook IS NOT NULL OR NOT has_function_privilege('supabase_auth_admin', 'public.custom_access_token_hook(jsonb)', 'EXECUTE') THEN
    RAISE EXCEPTION 'D68: the hook''s EXECUTE changed: %', v_hook;
  END IF;
END;
$$;

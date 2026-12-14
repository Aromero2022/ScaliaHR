-- D68 (Phase 11 PR 6c, item 6, decision 12; D21): sign-in by employee number.
-- An employee number is unique only within a tenant, so it signs in only with
-- the tenant named first by its subdomain or company code (D21); the sign-in
-- action passes the tenant it resolved, never a value from the form.
--
-- 1. users.employee_id, before anything else: values outside the format or
--    repeated within a tenant are counted per tenant and the migration fails
--    with those counts, changing nothing (decision 12). Never the values
--    themselves, and never a silent fix. Then:
--    - a CHECK of the format: NULL, or 1 to 64 characters with no surrounding
--      spaces, no control character (U+0001-U+001F, U+007F-U+009F), no
--      Unicode space or zero-width character (U+00A0, U+1680, U+2000-U+200D,
--      U+2028, U+2029, U+202F, U+205F, U+2060, U+3000, U+FEFF; all written
--      out so the rule does not hang on the database's locale) and no "@" (the
--      form reads an identifier with "@" as an email, so such a number could
--      never sign in). The form trims Unicode spaces (JavaScript's trim) and
--      the database only ASCII spaces (btrim): with none of the others stored
--      anywhere, a stored number is always the one typed. The sign-in's zod
--      takes the same characters and counts the length the same way (code
--      points, as char_length does);
--    - a partial unique index on (tenant_id, lower(btrim(employee_id))) for
--      the rows not deleted: unique per tenant, without regard to case.
--    D22: both narrow what users.employee_id takes, and no write path of the
--    running image or of the one before writes a value they refuse: seed.sql
--    (EMP-NNN), load/seed.mjs (TAG-NNNNN), createTenant (NULL) and
--    scripts/link-owner.sh (OWN-NNNN). No screen writes the column yet (the
--    connectors of PR 10 will).
--
-- 2. Three functions, each SECURITY DEFINER with an empty search_path and
--    schema-qualified names; only prisma_app executes them (EXECUTE revoked
--    from PUBLIC, anon, authenticated and service_role).
--    - login_email_for(p_tenant_slug, p_employee_id): the Auth address
--      (auth.users.email, D57) of the person with that number in that tenant,
--      only when the tenant is not suspended and allows numbers
--      (login_identifier employee_id or both), and the person is not deleted
--      or anonymized, is not INACTIVE or TERMINATED (the rule of
--      session_account_tenant(), 20261223000200) and has an account with an
--      active membership in the tenant. Otherwise NULL, also without a tenant:
--      a number is never resolved without its company. It runs before any
--      session, so it reads no claims (the shape of rate_limit_consume, D28).
--    - login_email_allowed(p_email): false only when an Auth account has that
--      address and its tenant (users.auth_uid, unique) signs in by number
--      alone. The action still makes its one call to Auth, with a random
--      password, so a refused email fails as a wrong password does. Both
--      lookups leave out SSO accounts (is_sso_user), which Auth's password
--      sign-in never matches; that also lets the address use Auth's unique
--      partial index instead of reading every account.
--    - login_policy_accounts_without_number(): how many active accounts of the
--      caller's tenant that sign in with a password (not SSO) have no number;
--      «Contraseña e inicio de sesión» shows it and refuses the change to
--      «solo número» while it is above 0. Like the two counts
--      of 20261225000200, it refuses (42501) a caller without
--      admin.manage_login_policy (edit), at AAL1 or without a tenant in the
--      claims, and answers 0 for a suspended tenant.
--
-- 3. prisma_app may update login_identifier too, under the UPDATE policy of
--    20261225000200 (the key at edit, AAL2, updated_by the caller's).
--
-- 4. The proof at the end fails the migration if the CHECK or the index is
--    missing or differs, prisma_app's column privileges on
--    tenant_login_policies differ from the six columns, or a function breaks
--    its contract.

-- ─── 1. users.employee_id ───────────────────────────────────────────────────

-- check:begin
DO $$
DECLARE
  v_format     text;
  v_duplicates text;
BEGIN
  SELECT string_agg(f.tenant_id::text || ': ' || f.n, ', ' ORDER BY f.tenant_id)
  INTO v_format
  FROM (
    SELECT u.tenant_id, count(*) AS n
    FROM public.users u
    WHERE u.employee_id IS NOT NULL
      AND (char_length(u.employee_id) NOT BETWEEN 1 AND 64
           OR u.employee_id <> btrim(u.employee_id)
           OR u.employee_id ~ '[\u0001-\u001f\u007f-\u009f\u00a0\u1680\u2000-\u200d\u2028\u2029\u202f\u205f\u2060\u3000\ufeff@]')
    GROUP BY u.tenant_id
  ) AS f;

  -- The rows that share a number with another row of their tenant, counted per tenant.
  SELECT string_agg(d.tenant_id::text || ': ' || d.n, ', ' ORDER BY d.tenant_id)
  INTO v_duplicates
  FROM (
    SELECT g.tenant_id, sum(g.c) AS n
    FROM (
      SELECT u.tenant_id, count(*) AS c
      FROM public.users u
      WHERE u.employee_id IS NOT NULL AND u.deleted_at IS NULL
      GROUP BY u.tenant_id, lower(btrim(u.employee_id))
      HAVING count(*) > 1
    ) AS g
    GROUP BY g.tenant_id
  ) AS d;

  IF v_format IS NOT NULL OR v_duplicates IS NOT NULL THEN
    RAISE EXCEPTION 'D68 (6c): employee numbers to fix before sign-in by number; nothing was changed'
      USING DETAIL = 'Rows outside the format, per tenant: ' || coalesce(v_format, 'none')
                     || '. Rows repeating a number of their tenant, per tenant: ' || coalesce(v_duplicates, 'none') || '.',
            HINT = 'The format is 1 to 64 characters, no surrounding spaces, no control characters, no Unicode space or '
                   || 'zero-width character, no "@"; a number is unique per tenant without regard to case among rows not deleted.';
  END IF;
END;
$$;
-- check:end

ALTER TABLE public.users ADD CONSTRAINT users_employee_id_format CHECK (
  employee_id IS NULL
  OR (char_length(employee_id) BETWEEN 1 AND 64
      AND employee_id = btrim(employee_id)
      AND employee_id !~ '[\u0001-\u001f\u007f-\u009f\u00a0\u1680\u2000-\u200d\u2028\u2029\u202f\u205f\u2060\u3000\ufeff@]')
);

CREATE UNIQUE INDEX d68_users_employee_id_per_tenant
  ON public.users (tenant_id, lower(btrim(employee_id)))
  WHERE employee_id IS NOT NULL AND deleted_at IS NULL;

-- ─── 2. The functions ───────────────────────────────────────────────────────

CREATE FUNCTION public.login_email_for(p_tenant_slug text, p_employee_id text)
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  -- The unique index (one live row per tenant and number) leaves one row at most.
  SELECT au.email::text
  FROM public.tenants t
  JOIN public.tenant_login_policies p
    ON p.tenant_id = t.id
   AND p.login_identifier IN ('employee_id', 'both')
  JOIN public.users u
    ON u.tenant_id = t.id
  JOIN public.user_tenant_memberships m
    ON m.user_id = u.auth_uid
   AND m.tenant_id = u.tenant_id
   AND m.is_active
  JOIN auth.users au
    ON au.id = u.auth_uid
   AND NOT au.is_sso_user
  WHERE t.slug = lower(btrim(p_tenant_slug))
    AND t.suspended_at IS NULL
    AND u.employee_id IS NOT NULL
    AND lower(btrim(u.employee_id)) = lower(btrim(p_employee_id))
    AND u.deleted_at IS NULL
    AND NOT u.is_anonymized
    AND u.status NOT IN ('INACTIVE', 'TERMINATED');
$$;

REVOKE ALL ON FUNCTION public.login_email_for(text, text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.login_email_for(text, text) TO prisma_app;

CREATE FUNCTION public.login_email_allowed(p_email text)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  -- Auth's address is unique in the instance (D57) and stored in lower case; users.auth_uid is unique.
  SELECT NOT EXISTS (
    SELECT 1
    FROM auth.users au
    JOIN public.users u ON u.auth_uid = au.id
    JOIN public.tenant_login_policies p ON p.tenant_id = u.tenant_id
    WHERE au.email = lower(btrim(p_email))
      AND NOT au.is_sso_user
      AND p.login_identifier = 'employee_id'
  );
$$;

REVOKE ALL ON FUNCTION public.login_email_allowed(text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.login_email_allowed(text) TO prisma_app;

CREATE FUNCTION public.login_policy_accounts_without_number()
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
    RAISE EXCEPTION 'D68: the accounts without an employee number need admin.manage_login_policy (edit) at AAL2'
      USING ERRCODE = '42501';
  END IF;
  IF EXISTS (SELECT 1 FROM public.tenants t WHERE t.id = v_tenant_id AND t.suspended_at IS NOT NULL) THEN
    RETURN 0;
  END IF;

  -- Every active account of the tenant that signs in with a password, the caller's included (login_email_for's
  -- rule): with numbers alone, each of them could no longer sign in. An SSO account (is_sso_user) never signs
  -- in with a password, so a missing number does not lock it out and it is not counted.
  SELECT count(*)::integer INTO v_without
  FROM public.users u
  JOIN public.user_tenant_memberships m
    ON m.user_id = u.auth_uid
   AND m.tenant_id = u.tenant_id
   AND m.is_active
  JOIN auth.users au
    ON au.id = u.auth_uid
   AND NOT au.is_sso_user
  WHERE u.tenant_id = v_tenant_id
    AND u.employee_id IS NULL
    AND u.deleted_at IS NULL
    AND NOT u.is_anonymized
    AND u.status NOT IN ('INACTIVE', 'TERMINATED');
  RETURN v_without;
END;
$$;

REVOKE ALL ON FUNCTION public.login_policy_accounts_without_number() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.login_policy_accounts_without_number() TO prisma_app;

-- ─── 3. The column prisma_app may now update ────────────────────────────────

GRANT UPDATE (login_identifier) ON public.tenant_login_policies TO prisma_app;

-- ─── 4. The proof ────────────────────────────────────────────────────────────

DO $$
DECLARE
  v_privileges text;
  v_count      integer;
  v_functions  text;
BEGIN
  -- The CHECK and the index as written above, as the catalog prints them back.
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint c
    WHERE c.conrelid = 'public.users'::regclass AND c.conname = 'users_employee_id_format' AND c.contype = 'c'
      AND c.convalidated
      AND pg_catalog.pg_get_constraintdef(c.oid) =
          'CHECK (((employee_id IS NULL) OR (((char_length(employee_id) >= 1) AND (char_length(employee_id) <= 64)) '
          || 'AND (employee_id = btrim(employee_id)) AND (employee_id !~ ''[\u0001-\u001f\u007f-\u009f\u00a0\u1680\u2000-\u200d\u2028\u2029\u202f\u205f\u2060\u3000\ufeff@]''::text))))'
  ) THEN
    RAISE EXCEPTION 'D68 (6c): users.employee_id has no validated format CHECK, or it differs';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_index i
    WHERE i.indexrelid = 'public.d68_users_employee_id_per_tenant'::regclass
      AND i.indisunique AND i.indisvalid
      AND pg_catalog.pg_get_indexdef(i.indexrelid) =
          'CREATE UNIQUE INDEX d68_users_employee_id_per_tenant ON public.users USING btree '
          || '(tenant_id, lower(btrim(employee_id))) WHERE ((employee_id IS NOT NULL) AND (deleted_at IS NULL))'
  ) THEN
    RAISE EXCEPTION 'D68 (6c): the unique index of employee numbers per tenant is missing or differs';
  END IF;

  -- prisma_app updates exactly the six columns now: the five of 6b-3 and login_identifier.
  SELECT string_agg(a.attname, ', ' ORDER BY a.attname)
  INTO v_privileges
  FROM pg_catalog.pg_attribute a
  WHERE a.attrelid = 'public.tenant_login_policies'::regclass AND a.attnum > 0 AND NOT a.attisdropped
    AND has_column_privilege('prisma_app', 'public.tenant_login_policies', a.attname, 'UPDATE');
  IF v_privileges IS DISTINCT FROM
     'login_identifier, mfa_required_for, password_max_age_days, password_min_length, password_require_symbol, updated_by' THEN
    RAISE EXCEPTION 'D68 (6c): prisma_app updates these columns of tenant_login_policies: %', v_privileges;
  END IF;

  SELECT string_agg(r.role || ' ' || p.priv, ', ')
  INTO v_privileges
  FROM (VALUES ('anon'), ('authenticated'), ('service_role'), ('worker_app'), ('email_enqueuer'),
               ('supabase_auth_admin')) AS r (role)
  CROSS JOIN (VALUES ('INSERT'), ('UPDATE'), ('DELETE')) AS p (priv)
  WHERE has_table_privilege(r.role, 'public.tenant_login_policies', p.priv)
     OR (p.priv <> 'DELETE' AND has_any_column_privilege(r.role, 'public.tenant_login_policies', p.priv));
  IF v_privileges IS NOT NULL THEN
    RAISE EXCEPTION 'D68 (6c): roles other than prisma_app write tenant_login_policies: %', v_privileges;
  END IF;

  -- The three functions exist, once each: SECURITY DEFINER, owned by postgres, empty search_path, prisma_app only.
  SELECT count(*)::integer
  INTO v_count
  FROM pg_catalog.pg_proc p
  WHERE p.pronamespace = 'public'::regnamespace
    AND p.proname IN ('login_email_for', 'login_email_allowed', 'login_policy_accounts_without_number');
  IF v_count <> 3 THEN
    RAISE EXCEPTION 'D68 (6c): % functions named as those of sign-in by number, not 3', v_count;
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
               OR has_function_privilege('worker_app', p.oid, 'EXECUTE')
               OR has_function_privilege('email_enqueuer', p.oid, 'EXECUTE')
               OR has_function_privilege('supabase_auth_admin', p.oid, 'EXECUTE') THEN 'executable beyond prisma_app'
           END AS problem
    FROM pg_catalog.pg_proc p
    WHERE p.pronamespace = 'public'::regnamespace
      AND p.proname IN ('login_email_for', 'login_email_allowed', 'login_policy_accounts_without_number')
  ) AS f
  WHERE f.problem IS NOT NULL;
  IF v_functions IS NOT NULL THEN
    RAISE EXCEPTION 'D68 (6c): the functions of sign-in by number break their contract: %', v_functions;
  END IF;
END;
$$;

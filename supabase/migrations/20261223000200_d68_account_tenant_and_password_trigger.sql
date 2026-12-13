-- D68 (Phase 11 PR 6b-1, items 4 and 5, decision 10).
--
-- 1. session_account_tenant(): the person's own tenant when the token carries
--    none. From PR 6b-1 a token at AAL1 of someone MFA is required of (MFA for
--    everyone, or an administrator under either value, decision 17) carries
--    no tenant_id. The server paths that took the tenant from the token
--    (AUTH_LOGIN, the MFA audits, limitWrite()'s bucket, the suspension check
--    of the step routes) get it here instead.
--    - `sub` comes only from the verified claims the server put in
--      request.jwt.claims (asSession), never from an argument.
--    - It answers through users.auth_uid, unique in the instance (D13), and
--      only with an active membership of that tenant.
--    - It returns nothing for a deleted, anonymized or inactive person
--      (INACTIVE or TERMINATED).
--    - It says whether the tenant is suspended, so a step route gives D21's
--      404 and the audits stay as they were for a suspended tenant.
--    - SECURITY DEFINER, empty search_path, EXECUTE for prisma_app only.
--
-- 2. The trigger on auth.users (decision 10). PR 6b-1 showed against the local
--    Auth (GoTrue v2.199.0) that a sign-in does not rewrite the stored hash
--    (password-change-trigger.test.ts pins it), so a change of the hash is a
--    change of the password, whatever path made it: the app, a direct call, the
--    admin API or a recovery link. The trigger records password_changed_at.
--    - It never raises: a failure writes a warning and lets Auth's update go
--      on, because an error there would stop every password change on the
--      instance, for every tenant.
--    - It never clears must_change_password: only the app's password-setting
--      actions do (PR 6b-2 and 6d), so a reset by HR keeps the flag it set.
--    - SECURITY DEFINER, empty search_path, schema-qualified names, EXECUTE
--      revoked from PUBLIC, anon, authenticated, service_role and prisma_app.
--    - The first password, set when the account is created, is an INSERT and
--      is not recorded: expiry counts from policy_started_at for an account
--      with no recorded change (item 4).

-- ─── 1. The person's own tenant ─────────────────────────────────────────────
CREATE FUNCTION public.session_account_tenant()
RETURNS TABLE (tenant_id uuid, user_id uuid, tenant_suspended boolean)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT u.tenant_id, u.id, t.suspended_at IS NOT NULL
  FROM public.users u
  JOIN public.tenants t ON t.id = u.tenant_id
  JOIN public.user_tenant_memberships m
    ON m.user_id = u.auth_uid
   AND m.tenant_id = u.tenant_id
   AND m.is_active
  WHERE u.auth_uid = (SELECT auth.uid())
    AND u.deleted_at IS NULL
    AND NOT u.is_anonymized
    AND u.status NOT IN ('INACTIVE', 'TERMINATED');
$$;

REVOKE ALL ON FUNCTION public.session_account_tenant() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.session_account_tenant() TO prisma_app;

-- ─── 2. Recording a password change ─────────────────────────────────────────
CREATE FUNCTION public.record_password_change()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  BEGIN
    INSERT INTO public.account_security_states AS s (user_id, tenant_id, password_changed_at, updated_at)
    SELECT u.id, u.tenant_id, pg_catalog.now(), pg_catalog.now()
    FROM public.users u
    WHERE u.auth_uid = NEW.id
    ON CONFLICT (user_id) DO UPDATE
      SET password_changed_at = EXCLUDED.password_changed_at,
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

CREATE TRIGGER record_password_change
  AFTER UPDATE OF encrypted_password ON auth.users
  FOR EACH ROW
  WHEN (OLD.encrypted_password IS DISTINCT FROM NEW.encrypted_password)
  EXECUTE FUNCTION public.record_password_change();

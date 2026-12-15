-- D68 (Phase 11 PR 6d-2, item 7c, decision 16): «Contraseña e inicio de
-- sesión» edits «¿Olvidaste tu contraseña?». prisma_app may update
-- self_service_reset_enabled (on by default, 20261223000100) under the UPDATE
-- policy of 20261225000200 (the key at edit and AAL2). password_reset_account
-- and the hook's rule 1 (20261228000100) read it: off, no account of the tenant
-- gets a link, and a request gets the same answer as an address with no
-- account.

GRANT UPDATE (self_service_reset_enabled) ON public.tenant_login_policies TO prisma_app;

-- ─── The proof ───────────────────────────────────────────────────────────────

DO $$
DECLARE
  v_columns text;
  v_privileges text;
BEGIN
  -- prisma_app updates exactly the nine columns now: the eight of 6d-1 and the switch.
  SELECT string_agg(a.attname, ', ' ORDER BY a.attname)
  INTO v_columns
  FROM pg_catalog.pg_attribute a
  WHERE a.attrelid = 'public.tenant_login_policies'::regclass AND a.attnum > 0 AND NOT a.attisdropped
    AND has_column_privilege('prisma_app', 'public.tenant_login_policies', a.attname, 'UPDATE');
  IF v_columns IS DISTINCT FROM
     'lockout_steps_minutes, lockout_threshold, login_identifier, mfa_required_for, password_max_age_days, '
     || 'password_min_length, password_require_symbol, self_service_reset_enabled, updated_by' THEN
    RAISE EXCEPTION 'D68 (6d-2): prisma_app updates these columns of tenant_login_policies: %', v_columns;
  END IF;

  SELECT string_agg(r.role || ' ' || p.priv, ', ')
  INTO v_privileges
  FROM (VALUES ('anon'), ('authenticated'), ('service_role'), ('worker_app'), ('email_enqueuer'),
               ('supabase_auth_admin')) AS r (role)
  CROSS JOIN (VALUES ('INSERT'), ('UPDATE'), ('DELETE')) AS p (priv)
  WHERE has_table_privilege(r.role, 'public.tenant_login_policies', p.priv)
     OR (p.priv <> 'DELETE' AND has_any_column_privilege(r.role, 'public.tenant_login_policies', p.priv));
  IF v_privileges IS NOT NULL THEN
    RAISE EXCEPTION 'D68 (6d-2): roles other than prisma_app write tenant_login_policies: %', v_privileges;
  END IF;
END;
$$;

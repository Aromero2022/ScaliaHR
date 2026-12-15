-- D68 (Phase 11 PR 6d-1, item 7a, decision 13): «Contraseña e inicio de
-- sesión» edits the lockout. prisma_app may update lockout_threshold (NULL
-- turns it off; 3 to 20) and lockout_steps_minutes (1 to 5 increasing steps of
-- 1 to 60 minutes), under the UPDATE policy of 20261225000200 (the key at edit
-- and AAL2); the CHECKs of 20261223000100 hold the bounds whatever the writer.
-- self_service_reset_enabled stays read-only until «Olvidé mi contraseña»
-- (PR 6d-2) reads it.

GRANT UPDATE (lockout_threshold, lockout_steps_minutes) ON public.tenant_login_policies TO prisma_app;

-- ─── The proof ───────────────────────────────────────────────────────────────

DO $$
DECLARE
  v_columns text;
  v_privileges text;
BEGIN
  -- prisma_app updates exactly the eight columns now: the six of 6c and the two of the lockout.
  SELECT string_agg(a.attname, ', ' ORDER BY a.attname)
  INTO v_columns
  FROM pg_catalog.pg_attribute a
  WHERE a.attrelid = 'public.tenant_login_policies'::regclass AND a.attnum > 0 AND NOT a.attisdropped
    AND has_column_privilege('prisma_app', 'public.tenant_login_policies', a.attname, 'UPDATE');
  IF v_columns IS DISTINCT FROM
     'lockout_steps_minutes, lockout_threshold, login_identifier, mfa_required_for, password_max_age_days, '
     || 'password_min_length, password_require_symbol, updated_by' THEN
    RAISE EXCEPTION 'D68 (6d-1): prisma_app updates these columns of tenant_login_policies: %', v_columns;
  END IF;

  SELECT string_agg(r.role || ' ' || p.priv, ', ')
  INTO v_privileges
  FROM (VALUES ('anon'), ('authenticated'), ('service_role'), ('worker_app'), ('email_enqueuer'),
               ('supabase_auth_admin')) AS r (role)
  CROSS JOIN (VALUES ('INSERT'), ('UPDATE'), ('DELETE')) AS p (priv)
  WHERE has_table_privilege(r.role, 'public.tenant_login_policies', p.priv)
     OR (p.priv <> 'DELETE' AND has_any_column_privilege(r.role, 'public.tenant_login_policies', p.priv));
  IF v_privileges IS NOT NULL THEN
    RAISE EXCEPTION 'D68 (6d-1): roles other than prisma_app write tenant_login_policies: %', v_privileges;
  END IF;
END;
$$;

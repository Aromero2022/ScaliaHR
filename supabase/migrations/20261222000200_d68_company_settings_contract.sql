-- D68 (Phase 11 PR 6a, item 1, decision 3): «Configuración de la empresa»
-- writes the tenant's time zone and language, the two rows platform.timezone
-- and platform.locale of system_configurations. Four SQL functions read them
-- (tenant_time_zone(), notification_delivery(), email_branding(),
-- tenant_email_locale(), all SECURITY DEFINER), so the rows stay where they
-- are and the contract of the table changes:
--
-- 1. Every tenant has both rows: the missing ones are added with the
--    platform's defaults (America/Mexico_City, es), as the platform. The app
--    never inserts a row.
-- 2. A guard checks every write, the platform's included: platform.timezone is
--    a JSON string naming a zone of pg_timezone_names that is not an
--    abbreviation (nor posix/, right/ or posixrules), platform.locale is "es"
--    or "en"; a refused value raises 23514 with config.invalid_time_zone or
--    config.invalid_locale. id, tenant_id, key and created_at never change
--    (config.identity_frozen), and updated_at is the database's own clock.
-- 3. The policies of 20261028020000 (any tenant admin inserted and updated any
--    key; no grant has let anyone use them since 20261214000100) are dropped.
--    prisma_app updates value_json and updated_at only, of those two keys
--    only, in the session's tenant, with admin.manage_company_settings (edit)
--    and AAL2. The key (view or edit) also reads those two rows. Every other
--    key (security.password_policy, company.branding, ...) stays unwritable
--    from the app, and there is no INSERT or DELETE for anyone but the
--    platform.
-- 4. The proof at the end fails the migration if a tenant lacks a row, a
--    stored value breaks the rule, another write policy is left, or a role
--    holds a write it should not.
--
-- The two rows predate this file (seeded since 20261022040000). The permission
-- key the policies below ask for was seeded by 20261222000100, before this file.

-- ─── 1. The rule and the guard ─────────────────────────────────────────────

-- The guard's rule for one key and value: the error message (config.invalid_time_zone or config.invalid_locale),
-- or NULL when the value is valid (or the key has no rule).
-- The proof below runs it over the stored rows; the guard over every write.
CREATE FUNCTION public.system_configuration_value_error(p_key text, p_value jsonb)
RETURNS text
LANGUAGE plpgsql
STABLE
SET search_path = ''
AS $$
DECLARE
  v_text text := CASE WHEN jsonb_typeof(p_value) = 'string' THEN p_value #>> '{}' END;
BEGIN
  IF p_key = 'platform.timezone' THEN
    -- A zone the database knows by its full name: posix/ and right/ are copies of the tz database with other
    -- rules, posixrules is a template, and an abbreviation (EST, UTC, CET, ...) is an offset, not a zone.
    IF v_text IS NULL
       OR v_text ~ '^(posix|right)/' OR v_text = 'posixrules'
       OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_timezone_names z WHERE z.name = v_text)
       OR EXISTS (SELECT 1 FROM pg_catalog.pg_timezone_abbrevs a WHERE upper(a.abbrev) = upper(v_text)) THEN
      RETURN 'config.invalid_time_zone';
    END IF;
  ELSIF p_key = 'platform.locale' THEN
    IF v_text IS NULL OR v_text NOT IN ('es', 'en') THEN
      RETURN 'config.invalid_locale';
    END IF;
  END IF;
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.system_configuration_value_error(text, jsonb)
  FROM PUBLIC, anon, authenticated, service_role, prisma_app;

CREATE FUNCTION public.system_configuration_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_error text;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF (NEW.id, NEW.tenant_id, NEW.key, NEW.created_at) IS DISTINCT FROM (OLD.id, OLD.tenant_id, OLD.key, OLD.created_at) THEN
      RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'config.identity_frozen';
    END IF;
    NEW.updated_at := now();
  END IF;
  v_error := public.system_configuration_value_error(NEW.key, NEW.value_json);
  IF v_error IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = v_error, DETAIL = NEW.key;
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.system_configuration_guard() FROM PUBLIC, anon, authenticated, service_role, prisma_app;

CREATE TRIGGER system_configurations_guard BEFORE INSERT OR UPDATE ON public.system_configurations
  FOR EACH ROW EXECUTE FUNCTION public.system_configuration_guard();

-- ─── 2. The missing rows, as the platform ──────────────────────────────────
-- Tenants made before create-tenant.ts wrote both rows (D42), and tenants made
-- by hand: each gets the default it lacks. The guard above checks them.

-- backfill:begin
INSERT INTO public.system_configurations (tenant_id, key, value_json)
SELECT t.id, d.key, d.value
FROM public.tenants t
CROSS JOIN (VALUES ('platform.timezone', '"America/Mexico_City"'::jsonb),
                   ('platform.locale', '"es"'::jsonb)) AS d (key, value)
WHERE NOT EXISTS (
  SELECT 1 FROM public.system_configurations c WHERE c.tenant_id = t.id AND c.key = d.key
);
-- backfill:end

-- ─── 3. Row level security and privileges ──────────────────────────────────

DROP POLICY system_configurations_insert ON public.system_configurations;
DROP POLICY system_configurations_update ON public.system_configurations;

-- anon reads nothing of a tenant's settings; service_role reads every tenant's rows, as every tenant table (the
-- platform's server key, never in the client), and writes nothing; no grant to worker_app (it reads through the
-- SECURITY DEFINER functions). authenticated keeps SELECT for the policies below and the tenant admins' list.
REVOKE ALL ON public.system_configurations FROM anon;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON public.system_configurations FROM service_role;
GRANT UPDATE (value_json, updated_at) ON public.system_configurations TO prisma_app;

-- The key (view or edit) reads the two rows. One SELECT policy (one permissive policy per role and action, D25):
-- the tenant admins' reading of every key (20261028080000) stays in it until 6b retires «Configuración del
-- sistema» (D68, decision 6), and 6b leaves only the key's part.
ALTER POLICY system_configurations_select ON public.system_configurations
  USING (
    tenant_id = (SELECT public.requesting_tenant_id())
    AND ((SELECT public.is_tenant_admin())
         OR (key IN ('platform.timezone', 'platform.locale')
             AND ((SELECT public.rbp_has_permission('admin.manage_company_settings', 'view'))
                  OR (SELECT public.rbp_has_permission('admin.manage_company_settings', 'edit')))))
  );

CREATE POLICY system_configurations_company_update ON public.system_configurations FOR UPDATE TO prisma_app
  USING (
    tenant_id = (SELECT public.requesting_tenant_id())
    AND key IN ('platform.timezone', 'platform.locale')
    AND (SELECT public.rbp_has_permission('admin.manage_company_settings', 'edit'))
    AND (SELECT public.requesting_aal2())
  )
  WITH CHECK (
    tenant_id = (SELECT public.requesting_tenant_id())
    AND key IN ('platform.timezone', 'platform.locale')
    AND (SELECT public.rbp_has_permission('admin.manage_company_settings', 'edit'))
    AND (SELECT public.requesting_aal2())
  );

-- ─── 4. The proof ────────────────────────────────────────────────────────────

DO $$
DECLARE
  v_missing text;
  v_invalid text;
  v_policies text;
  v_writes text;
BEGIN
  SELECT string_agg(t.id::text || ' ' || d.key, '; ')
  INTO v_missing
  FROM public.tenants t
  CROSS JOIN (VALUES ('platform.timezone'), ('platform.locale')) AS d (key)
  WHERE NOT EXISTS (SELECT 1 FROM public.system_configurations c WHERE c.tenant_id = t.id AND c.key = d.key);
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION 'D68: tenants without a platform setting: %', v_missing;
  END IF;

  -- The rule once per distinct value, not per tenant: each zone check reads all of pg_timezone_names. The
  -- materialized CTE keeps the planner from evaluating the rule before the DISTINCT.
  WITH stored AS MATERIALIZED (
    SELECT DISTINCT key, value_json FROM public.system_configurations
  ), refused AS (
    SELECT s.key, s.value_json FROM stored s
    WHERE public.system_configuration_value_error(s.key, s.value_json) IS NOT NULL
  )
  SELECT string_agg(c.tenant_id::text || ' ' || c.key || '=' || c.value_json::text, '; ')
  INTO v_invalid
  FROM public.system_configurations c
  JOIN refused r ON r.key = c.key AND r.value_json = c.value_json;
  IF v_invalid IS NOT NULL THEN
    RAISE EXCEPTION 'D68: stored platform settings the guard refuses: %', v_invalid;
  END IF;

  SELECT string_agg(p.policyname || ' ' || p.cmd, ', ')
  INTO v_policies
  FROM pg_policies p
  WHERE p.schemaname = 'public' AND p.tablename = 'system_configurations'
    AND p.cmd IN ('INSERT', 'UPDATE', 'ALL')
    AND p.policyname <> 'system_configurations_company_update';
  IF v_policies IS NOT NULL THEN
    RAISE EXCEPTION 'D68: other write policies on system_configurations: %', v_policies;
  END IF;

  SELECT string_agg(r.role || ' ' || r.priv, ', ')
  INTO v_writes
  FROM (VALUES ('anon'), ('authenticated'), ('prisma_app'), ('service_role'), ('worker_app'), ('email_enqueuer')) AS r0 (role)
  CROSS JOIN LATERAL (
    SELECT r0.role, p.priv
    FROM (VALUES ('INSERT'), ('DELETE'), ('TRUNCATE')) AS p (priv)
    WHERE has_table_privilege(r0.role, 'public.system_configurations', p.priv)
    UNION ALL
    SELECT r0.role, 'UPDATE (' || a.attname || ')'
    FROM pg_catalog.pg_attribute a
    WHERE a.attrelid = 'public.system_configurations'::regclass AND a.attnum > 0 AND NOT a.attisdropped
      AND has_column_privilege(r0.role, 'public.system_configurations', a.attname, 'UPDATE')
      AND NOT (r0.role = 'prisma_app' AND a.attname IN ('value_json', 'updated_at'))
  ) AS r;
  IF v_writes IS NOT NULL THEN
    RAISE EXCEPTION 'D68: writes on system_configurations that only the platform may hold: %', v_writes;
  END IF;
END;
$$;

-- D64, Phase 11 PR 3a: the platform's license as the ceiling and the
-- tenant's switch within it.
--
-- 1. tenant_modules: one row per tenant and licensed module. `licensed` is
--    written only by the platform (rbp_writer_is_platform(): migrations, the
--    seed, scripts/platform-license.mjs and createTenant through adminPrisma);
--    `enabled` is the tenant's switch, which prisma_app may update when the
--    caller holds admin.manage_modules (edit). A missing row is a module the
--    tenant was never licensed. Inserting a row is the first licensing, and the
--    module starts enabled (the customer rented it to use it). Taking the
--    license away keeps `enabled`, so a license given back restores the
--    tenant's last choice. EC is the base module: every tenant gets its row
--    when it is created, and its switch is always on.
-- 2. tenant_module_dependencies: which module requires which. Empty: a
--    dependency is added by the phase whose code reads another module's tables
--    (D64, accepted on 2026-12-06).
-- 3. tenants.is_*_active stays the effective value every reader reads (can()
--    through rbp_context, rbp_module_active in RLS, tenant_module_flags):
--    licensed AND enabled AND every requirement effective. Only
--    tenant_modules_apply() writes it; a guard on tenants refuses any value that
--    disagrees with tenant_modules, from any role, migrations and the seed
--    included (D12 as changed by D64).
--
-- No app role holds DELETE on tenant_modules or its dependencies; no app role
-- deletes a row (a license taken away is licensed = false). A tenant's rows go
-- only with the tenant (ON DELETE CASCADE) or a platform restore.

-- ─── 1. Tables ─────────────────────────────────────────────────────────────

CREATE TABLE public.tenant_modules (
  tenant_id    uuid                 NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  module       public.tenant_module NOT NULL,
  licensed     boolean              NOT NULL DEFAULT true,
  enabled      boolean              NOT NULL DEFAULT true,
  license_note text,
  created_at   timestamptz          NOT NULL DEFAULT now(),
  updated_at   timestamptz          NOT NULL DEFAULT now(),
  updated_by   uuid,
  PRIMARY KEY (tenant_id, module),
  CONSTRAINT tenant_modules_updated_by_fkey FOREIGN KEY (tenant_id, updated_by)
    REFERENCES public.users(tenant_id, id),
  -- EC is the base module: the tenant cannot switch it off, and its license is
  -- a condition of having a tenant, so no one takes it away (D64, decision 2).
  CONSTRAINT tenant_modules_ec_enabled CHECK (module <> 'ec' OR (licensed AND enabled)),
  CONSTRAINT tenant_modules_license_note_len CHECK (license_note IS NULL OR length(license_note) <= 500)
);

CREATE INDEX idx_tenant_modules_updated_by ON public.tenant_modules (tenant_id, updated_by);

COMMENT ON TABLE public.tenant_modules IS
  'D64: the platform''s license (licensed) and the tenant''s switch (enabled) per module.';

CREATE TABLE public.tenant_module_dependencies (
  module   public.tenant_module NOT NULL,
  requires public.tenant_module NOT NULL,
  PRIMARY KEY (module, requires),
  CONSTRAINT tenant_module_dependencies_not_self CHECK (module <> requires)
);

CREATE INDEX idx_tenant_module_dependencies_requires ON public.tenant_module_dependencies (requires);

COMMENT ON TABLE public.tenant_module_dependencies IS
  'D64: module requires requires. Written only by migrations, each with its test.';

ALTER TABLE public.tenant_modules ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tenant_modules FORCE ROW LEVEL SECURITY;
ALTER TABLE public.tenant_module_dependencies ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tenant_module_dependencies FORCE ROW LEVEL SECURITY;

-- Supabase's default privileges grant every new table to the API roles; none
-- of them keeps anything it is not given back below. service_role bypasses
-- RLS, so it only reads, as it reads every other table, and writes nothing.
REVOKE ALL ON public.tenant_modules FROM PUBLIC, anon, authenticated, service_role, prisma_app;
REVOKE ALL ON public.tenant_module_dependencies FROM PUBLIC, anon, authenticated, service_role, prisma_app;

GRANT SELECT (tenant_id, module, licensed, enabled, updated_at) ON public.tenant_modules TO authenticated;
GRANT SELECT (tenant_id, module, licensed, enabled, license_note, created_at, updated_at, updated_by)
  ON public.tenant_modules TO prisma_app;
GRANT UPDATE (enabled) ON public.tenant_modules TO prisma_app;
GRANT SELECT ON public.tenant_modules TO service_role;
GRANT SELECT ON public.tenant_module_dependencies TO authenticated, prisma_app, service_role;

CREATE POLICY tenant_modules_select ON public.tenant_modules
  FOR SELECT TO authenticated, prisma_app
  USING (
    tenant_id = (SELECT public.requesting_tenant_id())
    AND ((SELECT public.rbp_has_permission('admin.manage_modules', 'view'))
         OR (SELECT public.rbp_has_permission('admin.manage_modules', 'edit')))
  );

CREATE POLICY tenant_modules_update ON public.tenant_modules
  FOR UPDATE TO prisma_app
  USING (
    tenant_id = (SELECT public.requesting_tenant_id())
    AND (SELECT public.rbp_has_permission('admin.manage_modules', 'edit'))
  )
  WITH CHECK (
    tenant_id = (SELECT public.requesting_tenant_id())
    AND (SELECT public.rbp_has_permission('admin.manage_modules', 'edit'))
  );

CREATE POLICY no_hard_delete_authenticated ON public.tenant_modules
  AS RESTRICTIVE FOR DELETE TO authenticated, prisma_app, service_role
  USING (false);

CREATE POLICY tenant_module_dependencies_select ON public.tenant_module_dependencies
  FOR SELECT TO authenticated, prisma_app
  USING (true);

-- ─── 2. The effective value ────────────────────────────────────────────────

-- The tenant's effective modules: licensed and enabled, minus every module
-- with a requirement that is not effective itself (to a fixed point).
CREATE FUNCTION public.tenant_modules_effective(p_tenant_id uuid)
RETURNS public.tenant_module[]
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_on   public.tenant_module[];
  v_next public.tenant_module[];
BEGIN
  SELECT coalesce(array_agg(tm.module), '{}') INTO v_on
  FROM public.tenant_modules tm
  WHERE tm.tenant_id = p_tenant_id AND tm.licensed AND tm.enabled;

  LOOP
    SELECT coalesce(array_agg(m), '{}') INTO v_next
    FROM unnest(v_on) AS m
    WHERE NOT EXISTS (
      SELECT 1 FROM public.tenant_module_dependencies d
      WHERE d.module = m AND NOT (d.requires = ANY (v_on))
    );
    EXIT WHEN cardinality(v_next) = cardinality(v_on);
    v_on := v_next;
  END LOOP;

  RETURN v_on;
END;
$$;

-- Writes the effective value into tenants.is_*_active. The only writer of
-- those columns: the guard below refuses any other value.
CREATE FUNCTION public.tenant_modules_apply(p_tenant_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  e public.tenant_module[];
BEGIN
  -- The tenant's lock first, so the value computed is the one written even
  -- when a switch commits meanwhile (the guard takes the same lock).
  PERFORM 1 FROM public.tenants t WHERE t.id = p_tenant_id FOR NO KEY UPDATE;
  e := public.tenant_modules_effective(p_tenant_id);
  UPDATE public.tenants t SET
    is_ec_active       = 'ec'       = ANY (e),
    is_pmgm_active     = 'pmgm'     = ANY (e),
    is_sdm_active      = 'sdm'      = ANY (e),
    is_rcm_active      = 'rcm'      = ANY (e),
    is_lms_active      = 'lms'      = ANY (e),
    is_onb_active      = 'onb'      = ANY (e),
    is_comp_active     = 'comp'     = ANY (e),
    is_wfa_active      = 'wfa'      = ANY (e),
    is_wfp_active      = 'wfp'      = ANY (e),
    is_tme_active      = 'tme'      = ANY (e),
    is_tih_active      = 'tih'      = ANY (e),
    is_pos_mgmt_active = 'pos_mgmt' = ANY (e)
  WHERE t.id = p_tenant_id
    AND (t.is_ec_active       IS DISTINCT FROM ('ec'       = ANY (e))
      OR t.is_pmgm_active     IS DISTINCT FROM ('pmgm'     = ANY (e))
      OR t.is_sdm_active      IS DISTINCT FROM ('sdm'      = ANY (e))
      OR t.is_rcm_active      IS DISTINCT FROM ('rcm'      = ANY (e))
      OR t.is_lms_active      IS DISTINCT FROM ('lms'      = ANY (e))
      OR t.is_onb_active      IS DISTINCT FROM ('onb'      = ANY (e))
      OR t.is_comp_active     IS DISTINCT FROM ('comp'     = ANY (e))
      OR t.is_wfa_active      IS DISTINCT FROM ('wfa'      = ANY (e))
      OR t.is_wfp_active      IS DISTINCT FROM ('wfp'      = ANY (e))
      OR t.is_tme_active      IS DISTINCT FROM ('tme'      = ANY (e))
      OR t.is_tih_active      IS DISTINCT FROM ('tih'      = ANY (e))
      OR t.is_pos_mgmt_active IS DISTINCT FROM ('pos_mgmt' = ANY (e)));
END;
$$;

-- ─── 3. The guard on tenant_modules ────────────────────────────────────────

CREATE FUNCTION public.tenant_modules_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_platform boolean := public.rbp_writer_is_platform();
  v_was_on   boolean := false;
  v_on       boolean;
  v_names    text;
BEGIN
  IF TG_OP = 'INSERT' THEN
    -- The first licensing. Only the platform licenses; the one row anyone may
    -- insert is EC's, licensed and on, which tenants_add_base_module() writes
    -- for every new tenant (no app role holds INSERT on this table anyway).
    IF NOT v_platform AND NOT (NEW.module = 'ec' AND NEW.licensed AND NEW.enabled) THEN
      RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'module.license_platform_only';
    END IF;
    IF NOT NEW.licensed OR NOT NEW.enabled THEN
      RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'module.first_license_starts_on';
    END IF;
  ELSE
    IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.module IS DISTINCT FROM OLD.module
       OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
      RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'module.identity_frozen';
    END IF;
    IF NOT v_platform AND (NEW.licensed IS DISTINCT FROM OLD.licensed
                           OR NEW.license_note IS DISTINCT FROM OLD.license_note) THEN
      RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'module.license_platform_only';
    END IF;
    IF NEW.enabled AND NOT OLD.enabled AND NOT NEW.licensed THEN
      RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'module.not_licensed';
    END IF;
    v_was_on := OLD.licensed AND OLD.enabled;
  END IF;

  v_on := NEW.licensed AND NEW.enabled;

  -- One writer of a tenant's modules at a time, so two switches cannot each
  -- pass the dependency check against the other's old state.
  -- NO KEY UPDATE: it serializes the writers of the tenant's modules without
  -- blocking the inserts of other tables that reference the tenant.
  PERFORM 1 FROM public.tenants t WHERE t.id = NEW.tenant_id FOR NO KEY UPDATE;

  IF v_on AND NOT v_was_on THEN
    SELECT string_agg(d.requires::text, ', ' ORDER BY d.requires) INTO v_names
    FROM public.tenant_module_dependencies d
    WHERE d.module = NEW.module
      AND NOT (d.requires = ANY (public.tenant_modules_effective(NEW.tenant_id)));
    IF v_names IS NOT NULL THEN
      RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'module.requires_inactive', DETAIL = v_names;
    END IF;
  ELSIF v_was_on AND NOT v_on THEN
    SELECT string_agg(tm.module::text, ', ' ORDER BY tm.module) INTO v_names
    FROM public.tenant_module_dependencies d
    JOIN public.tenant_modules tm
      ON tm.tenant_id = NEW.tenant_id AND tm.module = d.module AND tm.licensed AND tm.enabled
    WHERE d.requires = NEW.module;
    IF v_names IS NOT NULL THEN
      RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'module.required_by_active', DETAIL = v_names;
    END IF;
  END IF;

  NEW.updated_at := now();
  NEW.updated_by := CASE WHEN v_platform THEN NULL ELSE public.current_app_user_id() END;
  RETURN NEW;
END;
$$;

CREATE TRIGGER tenant_modules_guard
  BEFORE INSERT OR UPDATE ON public.tenant_modules
  FOR EACH ROW EXECUTE FUNCTION public.tenant_modules_guard();

CREATE FUNCTION public.tenant_modules_derive()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  PERFORM public.tenant_modules_apply(NEW.tenant_id);
  RETURN NULL;
END;
$$;

CREATE TRIGGER tenant_modules_derive
  AFTER INSERT OR UPDATE ON public.tenant_modules
  FOR EACH ROW EXECUTE FUNCTION public.tenant_modules_derive();

-- A dependency added or removed by a migration changes what is effective in
-- every tenant at once. A cycle is refused: its modules could only be on
-- together, and none could be switched on alone.
CREATE FUNCTION public.tenant_module_dependencies_derive()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid;
  v_cycle  text;
BEGIN
  WITH RECURSIVE reach(module, requires) AS (
    SELECT d.module, d.requires FROM public.tenant_module_dependencies d
    UNION
    SELECT r.module, d.requires FROM reach r
    JOIN public.tenant_module_dependencies d ON d.module = r.requires
  )
  SELECT string_agg(DISTINCT r.module::text, ', ') INTO v_cycle
  FROM reach r WHERE r.module = r.requires;
  IF v_cycle IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'module.dependency_cycle', DETAIL = v_cycle;
  END IF;

  FOR v_tenant IN SELECT t.id FROM public.tenants t ORDER BY t.id LOOP
    PERFORM public.tenant_modules_apply(v_tenant);
  END LOOP;
  RETURN NULL;
END;
$$;

CREATE TRIGGER tenant_module_dependencies_derive
  AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON public.tenant_module_dependencies
  FOR EACH STATEMENT EXECUTE FUNCTION public.tenant_module_dependencies_derive();

-- ─── 4. Backfill: today's flags become licenses, with no effective change ──
-- Every module a tenant has on today is licensed and enabled; EC is licensed
-- and enabled for every tenant. A tenant with EC off today would change, so
-- the migration stops instead. tenant-modules-backfill.test.ts runs the
-- block between the markers.

-- backfill:begin
DO $$
DECLARE
  v_off text;
BEGIN
  SELECT string_agg(t.id::text, ', ' ORDER BY t.id) INTO v_off
  FROM public.tenants t
  WHERE NOT t.is_ec_active
    AND NOT EXISTS (SELECT 1 FROM public.tenant_modules tm WHERE tm.tenant_id = t.id);
  IF v_off IS NOT NULL THEN
    RAISE EXCEPTION 'D64: EC is the base module and these tenants have it off: %', v_off;
  END IF;
END;
$$;

INSERT INTO public.tenant_modules (tenant_id, module)
SELECT t.id, m.module
FROM public.tenants t
CROSS JOIN LATERAL (VALUES
  ('ec'::public.tenant_module,       true),
  ('pmgm'::public.tenant_module,     t.is_pmgm_active),
  ('sdm'::public.tenant_module,      t.is_sdm_active),
  ('rcm'::public.tenant_module,      t.is_rcm_active),
  ('lms'::public.tenant_module,      t.is_lms_active),
  ('onb'::public.tenant_module,      t.is_onb_active),
  ('comp'::public.tenant_module,     t.is_comp_active),
  ('wfa'::public.tenant_module,      t.is_wfa_active),
  ('wfp'::public.tenant_module,      t.is_wfp_active),
  ('tme'::public.tenant_module,      t.is_tme_active),
  ('tih'::public.tenant_module,      t.is_tih_active),
  ('pos_mgmt'::public.tenant_module, t.is_pos_mgmt_active)
) AS m(module, active)
WHERE m.active
ON CONFLICT (tenant_id, module) DO NOTHING;

DO $$
DECLARE
  v_missing text;
BEGIN
  SELECT string_agg(t.id::text, ', ' ORDER BY t.id) INTO v_missing
  FROM public.tenants t
  WHERE NOT EXISTS (SELECT 1 FROM public.tenant_modules tm WHERE tm.tenant_id = t.id AND tm.module = 'ec');
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION 'D64: these tenants have no EC row after the backfill: %', v_missing;
  END IF;
END;
$$;
-- backfill:end

-- ─── 5. The guard on tenants and EC for every new tenant ───────────────────

CREATE FUNCTION public.tenants_module_flags_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  e public.tenant_module[] := '{}';
BEGIN
  -- A new tenant has no license yet (EC's row is added after the insert).
  IF TG_OP = 'UPDATE' THEN
    e := public.tenant_modules_effective(NEW.id);
  END IF;
  IF NEW.is_ec_active          IS DISTINCT FROM ('ec'       = ANY (e))
     OR NEW.is_pmgm_active     IS DISTINCT FROM ('pmgm'     = ANY (e))
     OR NEW.is_sdm_active      IS DISTINCT FROM ('sdm'      = ANY (e))
     OR NEW.is_rcm_active      IS DISTINCT FROM ('rcm'      = ANY (e))
     OR NEW.is_lms_active      IS DISTINCT FROM ('lms'      = ANY (e))
     OR NEW.is_onb_active      IS DISTINCT FROM ('onb'      = ANY (e))
     OR NEW.is_comp_active     IS DISTINCT FROM ('comp'     = ANY (e))
     OR NEW.is_wfa_active      IS DISTINCT FROM ('wfa'      = ANY (e))
     OR NEW.is_wfp_active      IS DISTINCT FROM ('wfp'      = ANY (e))
     OR NEW.is_tme_active      IS DISTINCT FROM ('tme'      = ANY (e))
     OR NEW.is_tih_active      IS DISTINCT FROM ('tih'      = ANY (e))
     OR NEW.is_pos_mgmt_active IS DISTINCT FROM ('pos_mgmt' = ANY (e)) THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'module.flags_derived',
      HINT = 'Write tenant_modules; is_*_active is derived from it (D64).';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER tenants_module_flags_guard
  BEFORE INSERT OR UPDATE OF
    is_ec_active, is_pmgm_active, is_sdm_active, is_rcm_active, is_lms_active, is_onb_active,
    is_comp_active, is_wfa_active, is_wfp_active, is_tme_active, is_tih_active, is_pos_mgmt_active
  ON public.tenants
  FOR EACH ROW EXECUTE FUNCTION public.tenants_module_flags_guard();

-- EC's license is a condition of having a tenant (D64, decision 2).
CREATE FUNCTION public.tenants_add_base_module()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  INSERT INTO public.tenant_modules (tenant_id, module) VALUES (NEW.id, 'ec')
  ON CONFLICT (tenant_id, module) DO NOTHING;
  RETURN NULL;
END;
$$;

CREATE TRIGGER tenants_add_base_module
  AFTER INSERT ON public.tenants
  FOR EACH ROW EXECUTE FUNCTION public.tenants_add_base_module();

-- prisma_app and service_role held INSERT and UPDATE on all of tenants at
-- table level, so D12's column REVOKE (20261031010000) never reached them. The
-- guard above refuses any value that disagrees with tenant_modules from every
-- role; the column privileges now say the same: no app role writes a flag.
REVOKE INSERT, UPDATE ON public.tenants FROM prisma_app, service_role;
GRANT INSERT (id, name, slug, domain, created_at, updated_at, suspended_at) ON public.tenants TO prisma_app, service_role;
GRANT UPDATE (name, slug, domain, updated_at, suspended_at) ON public.tenants TO prisma_app, service_role;

-- ─── 6. Privileges of the functions ────────────────────────────────────────
-- Trigger functions run as their owner; nobody calls them directly.
REVOKE ALL ON FUNCTION public.tenant_modules_effective(uuid) FROM PUBLIC, anon, authenticated, service_role, prisma_app;
REVOKE ALL ON FUNCTION public.tenant_modules_apply(uuid) FROM PUBLIC, anon, authenticated, service_role, prisma_app;
REVOKE ALL ON FUNCTION public.tenant_modules_guard() FROM PUBLIC, anon, authenticated, service_role, prisma_app;
REVOKE ALL ON FUNCTION public.tenant_modules_derive() FROM PUBLIC, anon, authenticated, service_role, prisma_app;
REVOKE ALL ON FUNCTION public.tenant_module_dependencies_derive() FROM PUBLIC, anon, authenticated, service_role, prisma_app;
REVOKE ALL ON FUNCTION public.tenants_module_flags_guard() FROM PUBLIC, anon, authenticated, service_role, prisma_app;
REVOKE ALL ON FUNCTION public.tenants_add_base_module() FROM PUBLIC, anon, authenticated, service_role, prisma_app;

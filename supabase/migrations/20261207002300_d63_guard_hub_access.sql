-- D63, Phase 11 PR 2a, safeguard 4: a hub tool's permission needs
-- admin_center.access (decision 1 of #111, D62).
--
-- A live role that holds a live catalog key with requires_admin_center holds
-- admin_center.access (view) too, live. Per role, not per person. A deferred
-- constraint trigger checks the role at commit, for every session but the
-- platform's (adminPrisma, the migrations; not guarded, D63), so a role
-- built in one transaction (the editor's «Guardar», «Copiar rol», the sign-up
-- seed) may list its keys in any order. It watches what can break the rule:
-- a permission added or changed, and admin_center.access soft-deleted or
-- removed. A role being deactivated, or gone with its tenant, needs nothing.
-- Today's seeded roles comply; the migration checks every live role first and
-- fails if one does not, so nothing is stripped silently.
--
-- A refusal is P0001 rbp.hub_needs_access (DETAIL: the hub key).

CREATE FUNCTION public.rbp_hub_access_violation(p_tenant_id uuid, p_role_id uuid)
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT rp.permission_key || ':' || rp.action::text
  FROM public.permission_roles pr
  JOIN public.role_permissions rp
    ON rp.tenant_id = pr.tenant_id AND rp.role_id = pr.id AND rp.deleted_at IS NULL
  JOIN public.rbp_permission_catalog c
    ON c.key = rp.permission_key AND c.action = rp.action AND c.requires_admin_center
  WHERE pr.tenant_id = p_tenant_id AND pr.id = p_role_id AND pr.deleted_at IS NULL
    AND NOT EXISTS (
      SELECT 1 FROM public.role_permissions a
      WHERE a.tenant_id = pr.tenant_id AND a.role_id = pr.id AND a.deleted_at IS NULL
        AND a.permission_key = 'admin_center.access' AND a.action = 'view')
  ORDER BY 1 LIMIT 1;
$$;

REVOKE ALL ON FUNCTION public.rbp_hub_access_violation(uuid, uuid) FROM PUBLIC, anon, authenticated, service_role, prisma_app;

DO $$
DECLARE
  v_bad text;
BEGIN
  SELECT string_agg(pr.tenant_id::text || ' ' || pr.name || ': ' || public.rbp_hub_access_violation(pr.tenant_id, pr.id), '; ')
  INTO v_bad
  FROM public.permission_roles pr
  WHERE pr.deleted_at IS NULL AND public.rbp_hub_access_violation(pr.tenant_id, pr.id) IS NOT NULL;
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'D63 safeguard 4: roles with a hub key and no admin_center.access: %', v_bad;
  END IF;
END;
$$;

CREATE FUNCTION public.rbp_guard_hub_access()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_row public.role_permissions;
  v_bad text;
BEGIN
  -- The platform's sessions are not guarded (D63).
  IF public.rbp_writer_is_platform() THEN
    RETURN NULL;
  END IF;
  v_row := CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  v_bad := public.rbp_hub_access_violation(v_row.tenant_id, v_row.role_id);
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'rbp.hub_needs_access', DETAIL = v_bad;
  END IF;
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.rbp_guard_hub_access() FROM PUBLIC, anon, authenticated, service_role, prisma_app;

CREATE CONSTRAINT TRIGGER role_permissions_guard_hub_access AFTER INSERT OR UPDATE OR DELETE ON public.role_permissions
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.rbp_guard_hub_access();

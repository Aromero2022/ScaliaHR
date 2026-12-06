-- D63, Phase 11 PR 2c: three new keys, and AAL2 by RBP instead of app_role (G4).
--
-- 1. Keys, seeded to the Owner and HR Administrator roles of every tenant
--    (by name, as 20261110010000 does; create-tenant.ts and seed.sql seed
--    new tenants the same way):
--      ec.manage_compensation (edit)        editing pay (G8)
--      admin.view_user_permissions (view)   «Ver permisos de usuario» (G3)
--      admin.manage_permission_groups (edit) «Gestionar grupos» (G3, as accepted)
--    admin.manage_tenant (edit) stays Owner-only; tenants_owner_update asks it
--    now (20261206020000), so an Owner role without it gets it here.
--    Only roles marked is_admin_role, as the seeded ones are: a custom role
--    someone named «Owner» gets nothing. This file runs before
--    20261206010000 and 20261206020000, which ask these keys, so no tenant
--    is ever without them between the two. A tenant whose admin roles were
--    renamed matches nothing: the migration lists it in a WARNING.
--    rbp-key-backfill.test.ts runs the block between the backfill markers.
--
-- 2. custom_access_token_hook writes rbp_admin: true when the person holds an
--    administrator-category permission in their tenant, through any grant.
--    The middleware runs on the Edge, without the database, and reads the
--    claim, as it read app_role; it is refreshed with the token (jwt_expiry
--    900 s). The list of administrator-category pairs is D63's catalog list,
--    kept here until PR 2a's rbp_permission_catalog replaces it. The module
--    flag is not asked: a key of an inactive module still asks AAL2.

-- ─── 1. Keys ───────────────────────────────────────────────────────────────

-- backfill:begin

INSERT INTO public.role_permissions (tenant_id, role_id, permission_key, action)
SELECT pr.tenant_id, pr.id, k.permission_key, k.action::public.rbp_action
FROM public.permission_roles pr
CROSS JOIN (VALUES
  ('ec.manage_compensation', 'edit'),
  ('admin.view_user_permissions', 'view'),
  ('admin.manage_permission_groups', 'edit')
) AS k(permission_key, action)
WHERE pr.name IN ('Owner', 'HR Administrator')
  AND pr.is_admin_role
  AND NOT EXISTS (
    SELECT 1 FROM public.role_permissions rp
    WHERE rp.role_id = pr.id AND rp.permission_key = k.permission_key
      AND rp.action = k.action::public.rbp_action
  );

INSERT INTO public.role_permissions (tenant_id, role_id, permission_key, action)
SELECT pr.tenant_id, pr.id, 'admin.manage_tenant', 'edit'::public.rbp_action
FROM public.permission_roles pr
WHERE pr.name = 'Owner'
  AND pr.is_admin_role
  AND NOT EXISTS (
    SELECT 1 FROM public.role_permissions rp
    WHERE rp.role_id = pr.id AND rp.permission_key = 'admin.manage_tenant'
      AND rp.action = 'edit'::public.rbp_action
  );

DO $$
DECLARE
  v_missing text;
BEGIN
  SELECT string_agg(t.id::text, ', ' ORDER BY t.id) INTO v_missing
  FROM public.tenants t
  WHERE NOT EXISTS (
    SELECT 1 FROM public.permission_roles pr
    WHERE pr.tenant_id = t.id AND pr.name = 'Owner' AND pr.is_admin_role
  );
  IF v_missing IS NOT NULL THEN
    RAISE WARNING 'D63: tenants without an admin role named Owner got no new keys: %', v_missing;
  END IF;
END;
$$;
-- backfill:end

-- ─── 2. Whether a person holds an administrator-category permission ────────

CREATE FUNCTION public.rbp_holds_admin_permission(p_tenant_id uuid, p_user_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.group_members gm
    JOIN public.role_grants rg ON rg.granted_group_id = gm.group_id AND rg.tenant_id = gm.tenant_id
    JOIN public.role_permissions rp ON rp.role_id = rg.role_id AND rp.tenant_id = rg.tenant_id
    WHERE gm.tenant_id = p_tenant_id
      AND gm.user_id = p_user_id
      AND (
        rp.permission_key LIKE 'admin.%'
        OR rp.permission_key IN (
          'admin_center.access',
          'arco.manage',
          'ec.manage_employees',
          'ec.manage_org_structure',
          'ec.manage_positions',
          'ec.manage_compensation',
          'pmgm.manage_goal_plans',
          'sdm.manage_succession'
        )
        OR (rp.permission_key IN ('tih.ontology', 'tih.job_requirements')
            AND rp.action = 'edit'::public.rbp_action)
      )
  );
$$;

-- Only the hook (SECURITY DEFINER, owner postgres) calls it.
REVOKE ALL ON FUNCTION public.rbp_holds_admin_permission(uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;

-- ─── 3. The hook: same as 20261104020000_d21_tenant_suspension.sql, plus rbp_admin ─

CREATE OR REPLACE FUNCTION public.custom_access_token_hook(event jsonb)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  claims      jsonb;
  v_user_id   uuid;
  v_tenant_id uuid;
  v_app_role  text;
  v_rbp_admin boolean := false;
BEGIN
  claims  := event->'claims';
  v_user_id := (event->>'user_id')::uuid;

  SELECT us.active_tenant_id INTO v_tenant_id
  FROM public.user_settings us
  JOIN public.user_tenant_memberships utm
    ON utm.user_id = us.user_id
   AND utm.tenant_id = us.active_tenant_id
   AND utm.is_active = true
  JOIN public.tenants t
    ON t.id = utm.tenant_id
   AND t.suspended_at IS NULL
  WHERE us.user_id = v_user_id;

  IF v_tenant_id IS NULL THEN
    SELECT utm.tenant_id INTO v_tenant_id
    FROM public.user_tenant_memberships utm
    JOIN public.tenants t
      ON t.id = utm.tenant_id
     AND t.suspended_at IS NULL
    WHERE utm.user_id = v_user_id
      AND utm.is_active = true
    ORDER BY utm.created_at
    LIMIT 1;
  END IF;

  IF v_tenant_id IS NOT NULL THEN
    SELECT utm.app_role INTO v_app_role
    FROM public.user_tenant_memberships utm
    WHERE utm.user_id = v_user_id
      AND utm.tenant_id = v_tenant_id
      AND utm.is_active = true;

    SELECT public.rbp_holds_admin_permission(v_tenant_id, u.id) INTO v_rbp_admin
    FROM public.users u
    WHERE u.auth_uid = v_user_id AND u.tenant_id = v_tenant_id;
  END IF;

  claims := jsonb_set(claims, '{tenant_id}', to_jsonb(COALESCE(v_tenant_id::text, '')));
  claims := jsonb_set(claims, '{app_role}',  to_jsonb(COALESCE(v_app_role, 'employee')));
  claims := jsonb_set(claims, '{rbp_admin}', to_jsonb(COALESCE(v_rbp_admin, false)));

  event := jsonb_set(event, '{claims}', claims);
  RETURN event;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.custom_access_token_hook(jsonb) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.custom_access_token_hook(jsonb) FROM anon;
REVOKE EXECUTE ON FUNCTION public.custom_access_token_hook(jsonb) FROM authenticated;
-- CREATE OR REPLACE keeps the default grant to service_role; only Auth calls the hook.
REVOKE EXECUTE ON FUNCTION public.custom_access_token_hook(jsonb) FROM service_role;
GRANT  EXECUTE ON FUNCTION public.custom_access_token_hook(jsonb) TO supabase_auth_admin;

-- D63, Phase 11 PR 2b: «Ver permisos de usuario» (View User Permission).
--
-- rbp_user_permissions(p_user_id): every (key, action, field) the person holds
-- through live rows, with the role, the group it is granted to, the target
-- population and its group, and whether its module is active for the tenant.
-- Its own query (it does not reuse rbp_context). The tenant comes from the
-- session's claims (requesting_tenant_id()), never from an argument; the scope
-- is the whole tenant, as SuccessFactors' tool, because it is an
-- administrator's (admin.view_user_permissions, view; G3).
--
-- The same 42501 (rbp.forbidden) for a caller without the permission, a
-- person of another tenant, one who does not exist and one who is not active
-- (status, deletion, anonymization), so ids cannot be probed. EXECUTE only for
-- prisma_app; the Server Action asks can() first, answers the same way and
-- writes USER_PERMISSIONS_VIEWED with the person as entity_id.

CREATE FUNCTION public.rbp_user_permissions(p_user_id uuid)
RETURNS TABLE (
  permission_key    text,
  action            public.rbp_action,
  field_key         text,
  role_id           uuid,
  role_name         text,
  group_id          uuid,
  group_name        text,
  target_population text,
  target_group_id   uuid,
  target_group_name text,
  module_active     boolean
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := public.requesting_tenant_id();
BEGIN
  IF v_tenant IS NULL
     OR NOT public.rbp_has_permission('admin.view_user_permissions', 'view')
     OR NOT EXISTS (SELECT 1 FROM public.users u
                    WHERE u.tenant_id = v_tenant AND u.id = p_user_id
                      AND u.status = 'ACTIVE' AND u.deleted_at IS NULL AND NOT u.is_anonymized) THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'rbp.forbidden';
  END IF;

  RETURN QUERY
  SELECT rp.permission_key, rp.action, rp.field_key,
         pr.id, pr.name, pg.id, pg.name,
         rg.target_population::text, rg.target_group_id, tg.name,
         public.rbp_module_active(v_tenant, rp.permission_key)
  FROM public.group_members gm
  JOIN public.permission_groups pg
    ON pg.tenant_id = gm.tenant_id AND pg.id = gm.group_id AND pg.deleted_at IS NULL
  JOIN public.role_grants rg
    ON rg.tenant_id = gm.tenant_id AND rg.granted_group_id = gm.group_id AND rg.deleted_at IS NULL
  JOIN public.permission_roles pr
    ON pr.tenant_id = rg.tenant_id AND pr.id = rg.role_id AND pr.deleted_at IS NULL
  JOIN public.role_permissions rp
    ON rp.tenant_id = rg.tenant_id AND rp.role_id = rg.role_id AND rp.deleted_at IS NULL
  LEFT JOIN public.permission_groups tg
    ON tg.tenant_id = rg.tenant_id AND tg.id = rg.target_group_id
  WHERE gm.tenant_id = v_tenant AND gm.user_id = p_user_id AND gm.deleted_at IS NULL
  ORDER BY rp.permission_key, rp.action, rp.field_key NULLS FIRST, pr.name, pg.name, rg.target_population::text;
END;
$$;

REVOKE ALL ON FUNCTION public.rbp_user_permissions(uuid) FROM PUBLIC, anon, authenticated, service_role, prisma_app;
GRANT EXECUTE ON FUNCTION public.rbp_user_permissions(uuid) TO prisma_app;

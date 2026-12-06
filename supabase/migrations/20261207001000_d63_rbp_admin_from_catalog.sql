-- D63, Phase 11 PR 2a, Paso 3: the claim rbp_admin from the catalog, and the
-- seventh direct reader filters deleted rows.
--
-- rbp_holds_admin_permission (20261206000500) decided «holds an
-- administrator-category permission» from a list written by hand. It now
-- reads the catalog (category = 'admin'), so a new administrator key forces
-- MFA enrollment (G4) the day the catalog lists it, with nothing else to
-- remember; rbp-admin-claim.test.ts fails if a catalog admin key does not
-- turn it on.
--
-- custom_access_token_hook reads the RBP tables only through it, so this is
-- the seventh direct reader of D63's list: it filters deleted_at on members,
-- grants, permissions, roles and groups, joining permission_roles and
-- permission_groups to do it, as the six of 20261207000300.
--
-- rbp_admin lives in the access token until it is refreshed (at most 900 s):
-- an administrator permission granted now asks MFA enrollment from the next
-- token, and one revoked now stops asking it from the next token. /admin-center
-- and the Server Actions ask AAL2 themselves, so neither depends on the claim.
--
-- The hook is unchanged and keeps EXECUTE for supabase_auth_admin only.

CREATE OR REPLACE FUNCTION public.rbp_holds_admin_permission(p_tenant_id uuid, p_user_id uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  SELECT EXISTS (
    SELECT 1
    FROM public.group_members gm
    JOIN public.permission_groups pg
      ON pg.id = gm.group_id AND pg.tenant_id = gm.tenant_id AND pg.deleted_at IS NULL
    JOIN public.role_grants rg
      ON rg.granted_group_id = gm.group_id AND rg.tenant_id = gm.tenant_id AND rg.deleted_at IS NULL
    JOIN public.permission_roles pr
      ON pr.id = rg.role_id AND pr.tenant_id = rg.tenant_id AND pr.deleted_at IS NULL
    JOIN public.role_permissions rp
      ON rp.role_id = rg.role_id AND rp.tenant_id = rg.tenant_id AND rp.deleted_at IS NULL
    JOIN public.rbp_permission_catalog c
      ON c.key = rp.permission_key AND c.action = rp.action
    WHERE gm.tenant_id = p_tenant_id
      AND gm.user_id = p_user_id
      AND gm.deleted_at IS NULL
      AND c.category = 'admin'
  );
$function$;

REVOKE ALL ON FUNCTION public.rbp_holds_admin_permission(uuid, uuid) FROM PUBLIC, anon, authenticated, service_role, prisma_app;
REVOKE EXECUTE ON FUNCTION public.custom_access_token_hook(jsonb) FROM PUBLIC, anon, authenticated, service_role, prisma_app;
GRANT EXECUTE ON FUNCTION public.custom_access_token_hook(jsonb) TO supabase_auth_admin;

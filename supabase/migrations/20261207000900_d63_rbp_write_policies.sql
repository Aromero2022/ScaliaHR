-- D63, Phase 11 PR 2a: the RBP write policies ask the permission the page
-- asks, not is_tenant_admin().
--
-- Roles, their permissions and their grants: admin.manage_roles (edit), the
-- key of «Gestionar roles». Groups and their members: admin.manage_permission_
-- groups (edit), the key of «Gestionar grupos» (G3 as accepted; groups stay
-- read-only in the app until PR 2b). Only prisma_app writes, by column
-- (20261207000100); it reaches rbp_has_permission as a member of
-- authenticated. The soft delete is an UPDATE: its new row passes the same
-- WITH CHECK, and its RETURNING the SELECT policies, which stay as D47 wrote
-- them. No DELETE policy (D46). Who may hand out what is the safeguards'
-- business (20261207002000 onwards), not the policies'.

DROP POLICY permission_roles_insert ON public.permission_roles;
DROP POLICY permission_roles_update ON public.permission_roles;
DROP POLICY role_permissions_insert ON public.role_permissions;
DROP POLICY role_permissions_update ON public.role_permissions;
DROP POLICY role_grants_insert ON public.role_grants;
DROP POLICY role_grants_update ON public.role_grants;
DROP POLICY permission_groups_insert ON public.permission_groups;
DROP POLICY permission_groups_update ON public.permission_groups;
DROP POLICY group_members_insert ON public.group_members;
DROP POLICY group_members_update ON public.group_members;

CREATE POLICY permission_roles_insert ON public.permission_roles FOR INSERT TO authenticated
  WITH CHECK (tenant_id = (SELECT public.requesting_tenant_id())
    AND (SELECT public.rbp_has_permission('admin.manage_roles', 'edit')));
CREATE POLICY permission_roles_update ON public.permission_roles FOR UPDATE TO authenticated
  USING (tenant_id = (SELECT public.requesting_tenant_id())
    AND (SELECT public.rbp_has_permission('admin.manage_roles', 'edit')))
  WITH CHECK (tenant_id = (SELECT public.requesting_tenant_id())
    AND (SELECT public.rbp_has_permission('admin.manage_roles', 'edit')));

CREATE POLICY role_permissions_insert ON public.role_permissions FOR INSERT TO authenticated
  WITH CHECK (tenant_id = (SELECT public.requesting_tenant_id())
    AND (SELECT public.rbp_has_permission('admin.manage_roles', 'edit')));
CREATE POLICY role_permissions_update ON public.role_permissions FOR UPDATE TO authenticated
  USING (tenant_id = (SELECT public.requesting_tenant_id())
    AND (SELECT public.rbp_has_permission('admin.manage_roles', 'edit')))
  WITH CHECK (tenant_id = (SELECT public.requesting_tenant_id())
    AND (SELECT public.rbp_has_permission('admin.manage_roles', 'edit')));

CREATE POLICY role_grants_insert ON public.role_grants FOR INSERT TO authenticated
  WITH CHECK (tenant_id = (SELECT public.requesting_tenant_id())
    AND (SELECT public.rbp_has_permission('admin.manage_roles', 'edit')));
CREATE POLICY role_grants_update ON public.role_grants FOR UPDATE TO authenticated
  USING (tenant_id = (SELECT public.requesting_tenant_id())
    AND (SELECT public.rbp_has_permission('admin.manage_roles', 'edit')))
  WITH CHECK (tenant_id = (SELECT public.requesting_tenant_id())
    AND (SELECT public.rbp_has_permission('admin.manage_roles', 'edit')));

CREATE POLICY permission_groups_insert ON public.permission_groups FOR INSERT TO authenticated
  WITH CHECK (tenant_id = (SELECT public.requesting_tenant_id())
    AND (SELECT public.rbp_has_permission('admin.manage_permission_groups', 'edit')));
CREATE POLICY permission_groups_update ON public.permission_groups FOR UPDATE TO authenticated
  USING (tenant_id = (SELECT public.requesting_tenant_id())
    AND (SELECT public.rbp_has_permission('admin.manage_permission_groups', 'edit')))
  WITH CHECK (tenant_id = (SELECT public.requesting_tenant_id())
    AND (SELECT public.rbp_has_permission('admin.manage_permission_groups', 'edit')));

CREATE POLICY group_members_insert ON public.group_members FOR INSERT TO authenticated
  WITH CHECK (tenant_id = (SELECT public.requesting_tenant_id())
    AND (SELECT public.rbp_has_permission('admin.manage_permission_groups', 'edit')));
CREATE POLICY group_members_update ON public.group_members FOR UPDATE TO authenticated
  USING (tenant_id = (SELECT public.requesting_tenant_id())
    AND (SELECT public.rbp_has_permission('admin.manage_permission_groups', 'edit')))
  WITH CHECK (tenant_id = (SELECT public.requesting_tenant_id())
    AND (SELECT public.rbp_has_permission('admin.manage_permission_groups', 'edit')));

-- D63, Phase 11 PR 2a: privileges by column on the five RBP tables.
--
-- Column grants add to table grants, so INSERT and UPDATE go first at table
-- level from anon, authenticated and prisma_app, and come back to prisma_app
-- by column only. The Data API keeps its reads (SELECT stays at table level,
-- as D59's PR 6 did for the workflow configuration); every write goes
-- through a Server Action as prisma_app, under the RLS policies.
--
-- Never updatable: tenant_id, the ids, role_id and group_id on the link
-- tables, is_admin_role and created_at. On the link tables only deleted_at is
-- updatable; it arrives with the soft delete (20261207000200).
-- is_admin_role has no column grant at all (D63, «is_admin_role is frozen»).
-- updated_at is writable where the row has one, so a raw write can set it.

REVOKE INSERT, UPDATE ON public.permission_roles  FROM anon, authenticated, prisma_app;
REVOKE INSERT, UPDATE ON public.permission_groups FROM anon, authenticated, prisma_app;
REVOKE INSERT, UPDATE ON public.role_permissions  FROM anon, authenticated, prisma_app;
REVOKE INSERT, UPDATE ON public.role_grants       FROM anon, authenticated, prisma_app;
REVOKE INSERT, UPDATE ON public.group_members     FROM anon, authenticated, prisma_app;

GRANT INSERT (id, tenant_id, name, description, updated_at) ON public.permission_roles TO prisma_app;
GRANT UPDATE (name, description, updated_at)                ON public.permission_roles TO prisma_app;

GRANT INSERT (id, tenant_id, name, description, updated_at) ON public.permission_groups TO prisma_app;
GRANT UPDATE (name, description, updated_at)                ON public.permission_groups TO prisma_app;

GRANT INSERT (id, tenant_id, role_id, permission_key, field_key, action) ON public.role_permissions TO prisma_app;

GRANT INSERT (id, tenant_id, role_id, granted_group_id, target_population, updated_at) ON public.role_grants TO prisma_app;

GRANT INSERT (id, tenant_id, group_id, user_id) ON public.group_members TO prisma_app;

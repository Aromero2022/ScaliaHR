-- D63, Phase 11 PR 2a: soft delete on the five RBP tables.
--
-- deleted_at and deleted_by are written only by the database. A BEFORE
-- trigger refuses a new row that arrives already deleted, sets deleted_at to
-- now() and deleted_by to the session's person when a row is deleted, and
-- refuses every other change to either column: deleted_at goes from NULL to a
-- time once, nobody brings a row back, and adding something again inserts a
-- new row (as admin_tool_favorites does, D62). deleted_by is NULL when no
-- person is in the session (a migration, or the platform through
-- adminPrisma).
--
-- The unique constraints become partial unique indexes WHERE deleted_at IS
-- NULL, so a deleted role's name, grant or membership can be added again.
-- UNIQUE (tenant_id, id) stays for the composite FKs. Every targeted
-- ON CONFLICT on these tables gains the same WHERE, or it fails with 42P10.
-- prisma_app gets UPDATE (deleted_at) by column; anon and authenticated
-- still write nothing (20261207000100).

ALTER TABLE public.permission_roles  ADD COLUMN deleted_at timestamptz, ADD COLUMN deleted_by uuid;
ALTER TABLE public.permission_groups ADD COLUMN deleted_at timestamptz, ADD COLUMN deleted_by uuid;
ALTER TABLE public.role_permissions  ADD COLUMN deleted_at timestamptz, ADD COLUMN deleted_by uuid;
ALTER TABLE public.role_grants       ADD COLUMN deleted_at timestamptz, ADD COLUMN deleted_by uuid;
ALTER TABLE public.group_members     ADD COLUMN deleted_at timestamptz, ADD COLUMN deleted_by uuid;

-- Composite FKs, so deleted_by is a person of the row's tenant. NO ACTION, not
-- SET NULL (which would null tenant_id too); a tenant's cascade (D23) removes
-- the person and the row in the same statement, which NO ACTION allows.
ALTER TABLE public.permission_roles  ADD CONSTRAINT permission_roles_deleted_by_fkey
  FOREIGN KEY (tenant_id, deleted_by) REFERENCES public.users (tenant_id, id);
ALTER TABLE public.permission_groups ADD CONSTRAINT permission_groups_deleted_by_fkey
  FOREIGN KEY (tenant_id, deleted_by) REFERENCES public.users (tenant_id, id);
ALTER TABLE public.role_permissions  ADD CONSTRAINT role_permissions_deleted_by_fkey
  FOREIGN KEY (tenant_id, deleted_by) REFERENCES public.users (tenant_id, id);
ALTER TABLE public.role_grants       ADD CONSTRAINT role_grants_deleted_by_fkey
  FOREIGN KEY (tenant_id, deleted_by) REFERENCES public.users (tenant_id, id);
ALTER TABLE public.group_members     ADD CONSTRAINT group_members_deleted_by_fkey
  FOREIGN KEY (tenant_id, deleted_by) REFERENCES public.users (tenant_id, id);

CREATE INDEX idx_permission_roles_deleted_by  ON public.permission_roles  (tenant_id, deleted_by);
CREATE INDEX idx_permission_groups_deleted_by ON public.permission_groups (tenant_id, deleted_by);
CREATE INDEX idx_role_permissions_deleted_by  ON public.role_permissions  (tenant_id, deleted_by);
CREATE INDEX idx_role_grants_deleted_by       ON public.role_grants       (tenant_id, deleted_by);
CREATE INDEX idx_group_members_deleted_by     ON public.group_members     (tenant_id, deleted_by);

CREATE FUNCTION public.rbp_soft_delete_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.deleted_at IS NOT NULL OR NEW.deleted_by IS NOT NULL THEN
      RAISE EXCEPTION 'rbp.soft_delete: a new % row cannot arrive deleted', TG_TABLE_NAME
        USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;

  IF OLD.deleted_at IS NOT NULL THEN
    IF NEW.deleted_at IS DISTINCT FROM OLD.deleted_at OR NEW.deleted_by IS DISTINCT FROM OLD.deleted_by THEN
      RAISE EXCEPTION 'rbp.soft_delete: a deleted % row stays deleted', TG_TABLE_NAME
        USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.deleted_at IS NOT NULL THEN
    NEW.deleted_at := now();
    NEW.deleted_by := public.current_app_user_id();
  ELSIF NEW.deleted_by IS NOT NULL THEN
    RAISE EXCEPTION 'rbp.soft_delete: deleted_by is written by the database'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.rbp_soft_delete_guard() FROM PUBLIC, anon, authenticated, service_role;

CREATE TRIGGER permission_roles_soft_delete  BEFORE INSERT OR UPDATE ON public.permission_roles
  FOR EACH ROW EXECUTE FUNCTION public.rbp_soft_delete_guard();
CREATE TRIGGER permission_groups_soft_delete BEFORE INSERT OR UPDATE ON public.permission_groups
  FOR EACH ROW EXECUTE FUNCTION public.rbp_soft_delete_guard();
CREATE TRIGGER role_permissions_soft_delete  BEFORE INSERT OR UPDATE ON public.role_permissions
  FOR EACH ROW EXECUTE FUNCTION public.rbp_soft_delete_guard();
CREATE TRIGGER role_grants_soft_delete       BEFORE INSERT OR UPDATE ON public.role_grants
  FOR EACH ROW EXECUTE FUNCTION public.rbp_soft_delete_guard();
CREATE TRIGGER group_members_soft_delete     BEFORE INSERT OR UPDATE ON public.group_members
  FOR EACH ROW EXECUTE FUNCTION public.rbp_soft_delete_guard();

-- Unique among live rows only.
ALTER TABLE public.permission_roles  DROP CONSTRAINT permission_roles_tenant_id_name_key;
ALTER TABLE public.permission_groups DROP CONSTRAINT permission_groups_tenant_id_name_key;
ALTER TABLE public.role_grants       DROP CONSTRAINT role_grants_role_id_granted_group_id_target_population_key;
ALTER TABLE public.group_members     DROP CONSTRAINT group_members_group_id_user_id_key;
DROP INDEX public.idx_role_permissions_unique_v2;

CREATE UNIQUE INDEX permission_roles_tenant_name_live  ON public.permission_roles  (tenant_id, name) WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX permission_groups_tenant_name_live ON public.permission_groups (tenant_id, name) WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX role_grants_live
  ON public.role_grants (role_id, granted_group_id, target_population) WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX group_members_live ON public.group_members (group_id, user_id) WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX role_permissions_live
  ON public.role_permissions (role_id, permission_key, coalesce(field_key, ''), action) WHERE deleted_at IS NULL;

GRANT UPDATE (deleted_at) ON public.permission_roles  TO prisma_app;
GRANT UPDATE (deleted_at) ON public.permission_groups TO prisma_app;
GRANT UPDATE (deleted_at) ON public.role_permissions  TO prisma_app;
GRANT UPDATE (deleted_at) ON public.role_grants       TO prisma_app;
GRANT UPDATE (deleted_at) ON public.group_members     TO prisma_app;

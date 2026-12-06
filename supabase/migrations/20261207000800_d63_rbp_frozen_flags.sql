-- D63, Phase 11 PR 2a: is_admin_role is frozen, and «All Employees» is
-- marked as the tenant's system group.
--
-- Who is writing (D63, «Safeguards, in the database»): the platform's
-- sessions are exempt by name, the migrations and the superuser connection
-- of adminPrisma (D30; the sign-up seed and the break-glass of RUNBOOK §13),
-- both «postgres», and supabase_admin, which runs Supabase's own. Every other
-- session is guarded (prisma_app, the Data API's authenticator, prisma_test),
-- so a new role cannot write unguarded. session_user, not current_user: inside
-- a SECURITY DEFINER function current_user is its owner. The safeguards of
-- 20261207002000 onwards ask the same function.
--
-- is_admin_role: no app role holds a column grant on it (20261207000100); a
-- trigger also refuses true on INSERT and any change on UPDATE from a guarded
-- session, whatever its privileges (service_role keeps table-level ones). A
-- new administrator role comes only from granting an existing one (G6).
--
-- is_system: «Todos los empleados» becomes the system group in PR 2b
-- (dynamic, every active person). Safeguard 2 protects it from now on, so the
-- flag arrives here: set on each tenant's «All Employees» by this migration,
-- by create-tenant.ts and by seed.sql, frozen like is_admin_role, at most one
-- live per tenant. Renaming the group does not move the flag.

CREATE FUNCTION public.rbp_writer_is_platform()
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT session_user IN ('postgres', 'supabase_admin');
$$;

-- Not SECURITY DEFINER: the triggers call it as the writer, so the writers hold EXECUTE.
REVOKE ALL ON FUNCTION public.rbp_writer_is_platform() FROM PUBLIC, anon, authenticated, service_role, prisma_app;
GRANT EXECUTE ON FUNCTION public.rbp_writer_is_platform() TO authenticated, service_role, prisma_app;

ALTER TABLE public.permission_groups ADD COLUMN is_system boolean NOT NULL DEFAULT false;

UPDATE public.permission_groups SET is_system = true WHERE name = 'All Employees';

CREATE UNIQUE INDEX permission_groups_one_system_live ON public.permission_groups (tenant_id)
  WHERE is_system AND deleted_at IS NULL;

CREATE FUNCTION public.rbp_frozen_flags_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF public.rbp_writer_is_platform() THEN
    RETURN NEW;
  END IF;
  IF TG_TABLE_NAME = 'permission_roles' THEN
    IF (TG_OP = 'INSERT' AND NEW.is_admin_role)
       OR (TG_OP = 'UPDATE' AND NEW.is_admin_role IS DISTINCT FROM OLD.is_admin_role) THEN
      RAISE EXCEPTION 'rbp.admin_role_frozen: is_admin_role is written only by a migration'
        USING ERRCODE = '42501';
    END IF;
  ELSIF (TG_OP = 'INSERT' AND NEW.is_system)
     OR (TG_OP = 'UPDATE' AND NEW.is_system IS DISTINCT FROM OLD.is_system) THEN
    RAISE EXCEPTION 'rbp.system_group_frozen: is_system is written only by a migration'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.rbp_frozen_flags_guard() FROM PUBLIC, anon, authenticated, service_role, prisma_app;

CREATE TRIGGER permission_roles_frozen_flags BEFORE INSERT OR UPDATE ON public.permission_roles
  FOR EACH ROW EXECUTE FUNCTION public.rbp_frozen_flags_guard();
CREATE TRIGGER permission_groups_frozen_flags BEFORE INSERT OR UPDATE ON public.permission_groups
  FOR EACH ROW EXECUTE FUNCTION public.rbp_frozen_flags_guard();

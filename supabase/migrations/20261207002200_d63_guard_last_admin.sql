-- D63, Phase 11 PR 2a, safeguard 3: the tenant keeps an administrator.
--
-- At least one active person (status ACTIVE, not deleted, not anonymized)
-- holds admin_center.access (view), admin.manage_roles (edit) and
-- admin.manage_tenant (edit), all three, through live rows. Every group is
-- static until PR 2b, which adds the exclusion of dynamic groups here.
--
-- A deferred constraint trigger on the five RBP tables and on users checks
-- the state at commit, for every guarded session: it does not ask which
-- person wrote, only that the session is not the platform's (adminPrisma, the
-- migrations and the purge are not guarded, D63; the platform's break-glass
-- restores an administrator). Only UPDATE and DELETE can take an
-- administrator away, so INSERT is not watched. A DELETE that comes with its
-- tenant's (a cascade) is skipped.
--
-- It skips the lock only when the row provably cannot change who holds the
-- three keys, and the test is conservative (it looks at every row, live or
-- not): on role_permissions, a key other than the three; on permission_roles
-- and role_grants, a role that has none of them; on permission_groups and
-- group_members, a group granted no such role; on users, a person in no group
-- granted one. Anything else takes pg_advisory_xact_lock on (6301, the
-- tenant), the key reserved for RBP writes per tenant, and then counts in a
-- new statement. RBP transactions run at READ COMMITTED (the guard raises
-- otherwise), so the count sees what another administrator committed while
-- this one waited: two administrators removing each other serialize and the
-- second is refused, and so is removing yourself when you are the last.
-- anonymize_user and every change to a person's status meet the same check.
--
-- Handing over: the administrator adds a successor to a group granted the
-- Owner role first (safeguard 1 is met: they hold what they hand out), and
-- only then leaves. A refusal is P0001 rbp.last_admin, with a HINT that names
-- the handover; rbp.read_committed when the isolation is not READ COMMITTED.

CREATE FUNCTION public.rbp_admin_holder_count(p_tenant_id uuid)
RETURNS integer
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT count(*)::integer FROM (
    SELECT gm.user_id
    FROM public.group_members gm
    JOIN public.users u
      ON u.tenant_id = gm.tenant_id AND u.id = gm.user_id
     AND u.status = 'ACTIVE' AND u.deleted_at IS NULL AND NOT u.is_anonymized
    JOIN public.permission_groups pg
      ON pg.tenant_id = gm.tenant_id AND pg.id = gm.group_id AND pg.deleted_at IS NULL
    JOIN public.role_grants rg
      ON rg.tenant_id = gm.tenant_id AND rg.granted_group_id = gm.group_id AND rg.deleted_at IS NULL
    JOIN public.permission_roles pr
      ON pr.tenant_id = rg.tenant_id AND pr.id = rg.role_id AND pr.deleted_at IS NULL
    JOIN public.role_permissions rp
      ON rp.tenant_id = rg.tenant_id AND rp.role_id = rg.role_id AND rp.deleted_at IS NULL
    WHERE gm.tenant_id = p_tenant_id AND gm.deleted_at IS NULL
      AND (rp.permission_key, rp.action) IN (
        ('admin_center.access', 'view'::public.rbp_action),
        ('admin.manage_roles', 'edit'::public.rbp_action),
        ('admin.manage_tenant', 'edit'::public.rbp_action))
    GROUP BY gm.user_id
    HAVING count(DISTINCT rp.permission_key) = 3
  ) holders;
$$;

REVOKE ALL ON FUNCTION public.rbp_admin_holder_count(uuid) FROM PUBLIC, anon, authenticated, service_role, prisma_app;

-- Does the role have any of the three keys, in any row, live or not?
CREATE FUNCTION public.rbp_role_has_admin_key(p_tenant_id uuid, p_role_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.role_permissions rp
    WHERE rp.tenant_id = p_tenant_id AND rp.role_id = p_role_id
      AND (rp.permission_key, rp.action) IN (
        ('admin_center.access', 'view'::public.rbp_action),
        ('admin.manage_roles', 'edit'::public.rbp_action),
        ('admin.manage_tenant', 'edit'::public.rbp_action)));
$$;

REVOKE ALL ON FUNCTION public.rbp_role_has_admin_key(uuid, uuid) FROM PUBLIC, anon, authenticated, service_role, prisma_app;

-- Is the group granted, in any row, a role with any of the three keys?
CREATE FUNCTION public.rbp_group_has_admin_key(p_tenant_id uuid, p_group_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.role_grants rg
    WHERE rg.tenant_id = p_tenant_id AND rg.granted_group_id = p_group_id
      AND public.rbp_role_has_admin_key(rg.tenant_id, rg.role_id));
$$;

REVOKE ALL ON FUNCTION public.rbp_group_has_admin_key(uuid, uuid) FROM PUBLIC, anon, authenticated, service_role, prisma_app;

CREATE FUNCTION public.rbp_guard_last_admin()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_relevant boolean;
BEGIN
  -- The platform's sessions (adminPrisma, the migrations, the purge) are not guarded (D63).
  IF public.rbp_writer_is_platform() THEN
    RETURN NULL;
  END IF;
  -- A tenant removed with its rows (a cascade): nothing to keep.
  IF TG_OP = 'DELETE' AND NOT EXISTS (SELECT 1 FROM public.tenants t WHERE t.id = OLD.tenant_id) THEN
    RETURN NULL;
  END IF;

  -- One statement per table: a plpgsql expression that names a field OLD lacks fails to plan.
  IF TG_TABLE_NAME = 'role_permissions' THEN
    v_relevant := (OLD.permission_key, OLD.action) IN (
      ('admin_center.access', 'view'::public.rbp_action),
      ('admin.manage_roles', 'edit'::public.rbp_action),
      ('admin.manage_tenant', 'edit'::public.rbp_action));
  ELSIF TG_TABLE_NAME = 'permission_roles' THEN
    v_relevant := public.rbp_role_has_admin_key(OLD.tenant_id, OLD.id);
  ELSIF TG_TABLE_NAME = 'role_grants' THEN
    v_relevant := public.rbp_role_has_admin_key(OLD.tenant_id, OLD.role_id);
  ELSIF TG_TABLE_NAME = 'permission_groups' THEN
    v_relevant := public.rbp_group_has_admin_key(OLD.tenant_id, OLD.id);
  ELSIF TG_TABLE_NAME = 'group_members' THEN
    v_relevant := public.rbp_group_has_admin_key(OLD.tenant_id, OLD.group_id);
  ELSE -- users
    v_relevant := EXISTS (
      SELECT 1 FROM public.group_members gm
      WHERE gm.tenant_id = OLD.tenant_id AND gm.user_id = OLD.id
        AND public.rbp_group_has_admin_key(gm.tenant_id, gm.group_id));
  END IF;
  IF NOT v_relevant THEN
    RETURN NULL;
  END IF;

  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'rbp.read_committed';
  END IF;
  PERFORM pg_advisory_xact_lock(6301, hashtext(OLD.tenant_id::text));
  -- A new statement, so a new snapshot: it sees what was committed while this waited.
  IF public.rbp_admin_holder_count(OLD.tenant_id) = 0 THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'rbp.last_admin',
      HINT = 'rbp.last_admin.handover';
  END IF;
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.rbp_guard_last_admin() FROM PUBLIC, anon, authenticated, service_role, prisma_app;

CREATE CONSTRAINT TRIGGER role_permissions_guard_last_admin AFTER UPDATE OR DELETE ON public.role_permissions
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.rbp_guard_last_admin();
CREATE CONSTRAINT TRIGGER permission_roles_guard_last_admin AFTER UPDATE OR DELETE ON public.permission_roles
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.rbp_guard_last_admin();
CREATE CONSTRAINT TRIGGER role_grants_guard_last_admin AFTER UPDATE OR DELETE ON public.role_grants
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.rbp_guard_last_admin();
CREATE CONSTRAINT TRIGGER permission_groups_guard_last_admin AFTER UPDATE OR DELETE ON public.permission_groups
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.rbp_guard_last_admin();
CREATE CONSTRAINT TRIGGER group_members_guard_last_admin AFTER UPDATE OR DELETE ON public.group_members
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.rbp_guard_last_admin();
-- users: only what makes a person stop counting (D47: status, deleted_at, is_anonymized).
CREATE CONSTRAINT TRIGGER users_guard_last_admin AFTER UPDATE OF status, deleted_at, is_anonymized OR DELETE ON public.users
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.rbp_guard_last_admin();

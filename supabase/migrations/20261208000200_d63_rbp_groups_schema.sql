-- D63, Phase 11 PR 2b: static and dynamic groups, their criteria, the source
-- of a membership and the population «Un grupo».
--
-- permission_groups.kind: static (people chosen by hand) or dynamic (people
-- who meet the criteria, written by the database's refresh, 20261208000400).
-- It is fixed once the group has a grant or a member, live or not (a
-- trigger), so a group never changes how its members came in after they did.
-- «Todos los empleados» (is_system) becomes dynamic with no criteria in
-- 20261208000500.
--
-- permission_group_criteria: one row per value. One nullable composite FK per
-- criterion (department, location, position, legal entity), each indexed,
-- plus «Tiene reportes directos» (G7, has_direct_reports: true or NULL); a
-- CHECK that exactly one is set and a partial unique index per value among
-- live rows. Within a criterion the values are OR, across criteria AND. The
-- FKs are NO ACTION: a single hard delete of a department still in a
-- criterion is refused, but a tenant's cascade (D23), which removes the
-- criteria in the same statement, is not. ENABLE + FORCE RLS, soft delete
-- (the same trigger as the five RBP tables) and no DELETE for anyone in the
-- app.
--
-- group_members.source: manual or criteria. No app role has a column grant on
-- it; the refresh writes criteria (20261208000400) and the default is manual.
--
-- role_grants.target_group_id: the group of the population «Un grupo», a
-- composite FK, an index (tenant_id, target_group_id) and a CHECK that it is
-- set exactly when the population is group. The live-unique index gains it
-- (coalesce, so NULL compares equal). A deactivated target group is an empty
-- population (20261208000300).
--
-- Privileges by column for prisma_app only, as for the five tables
-- (20261207000100): kind on INSERT (and UPDATE, which the trigger limits),
-- the criteria's values on INSERT and deleted_at on UPDATE,
-- target_group_id on INSERT. anon and authenticated write nothing.

CREATE TYPE public.rbp_group_kind AS ENUM ('static', 'dynamic');
CREATE TYPE public.rbp_member_source AS ENUM ('manual', 'criteria');

ALTER TABLE public.permission_groups
  ADD COLUMN kind public.rbp_group_kind NOT NULL DEFAULT 'static';

ALTER TABLE public.group_members
  ADD COLUMN source public.rbp_member_source NOT NULL DEFAULT 'manual';

-- ── Criteria ──────────────────────────────────────────────────────────
CREATE TABLE public.permission_group_criteria (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  group_id           uuid NOT NULL,
  department_id      uuid,
  location_id        uuid,
  position_id        uuid,
  legal_entity_id    uuid,
  has_direct_reports boolean,
  created_at         timestamptz NOT NULL DEFAULT now(),
  deleted_at         timestamptz,
  deleted_by         uuid,
  CONSTRAINT permission_group_criteria_tenant_id_id_key UNIQUE (tenant_id, id),
  CONSTRAINT permission_group_criteria_group_fkey
    FOREIGN KEY (tenant_id, group_id) REFERENCES public.permission_groups (tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT permission_group_criteria_department_fkey
    FOREIGN KEY (tenant_id, department_id) REFERENCES public.departments (tenant_id, id),
  CONSTRAINT permission_group_criteria_location_fkey
    FOREIGN KEY (tenant_id, location_id) REFERENCES public.locations (tenant_id, id),
  CONSTRAINT permission_group_criteria_position_fkey
    FOREIGN KEY (tenant_id, position_id) REFERENCES public.positions (tenant_id, id),
  CONSTRAINT permission_group_criteria_legal_entity_fkey
    FOREIGN KEY (tenant_id, legal_entity_id) REFERENCES public.legal_entities (tenant_id, id),
  CONSTRAINT permission_group_criteria_deleted_by_fkey
    FOREIGN KEY (tenant_id, deleted_by) REFERENCES public.users (tenant_id, id),
  CONSTRAINT permission_group_criteria_has_direct_reports_true
    CHECK (has_direct_reports IS NULL OR has_direct_reports),
  CONSTRAINT permission_group_criteria_exactly_one
    CHECK (num_nonnulls(department_id, location_id, position_id, legal_entity_id, has_direct_reports) = 1)
);

CREATE INDEX idx_permission_group_criteria_group        ON public.permission_group_criteria (tenant_id, group_id);
CREATE INDEX idx_permission_group_criteria_department   ON public.permission_group_criteria (tenant_id, department_id);
CREATE INDEX idx_permission_group_criteria_location     ON public.permission_group_criteria (tenant_id, location_id);
CREATE INDEX idx_permission_group_criteria_position     ON public.permission_group_criteria (tenant_id, position_id);
CREATE INDEX idx_permission_group_criteria_legal_entity ON public.permission_group_criteria (tenant_id, legal_entity_id);
CREATE INDEX idx_permission_group_criteria_deleted_by   ON public.permission_group_criteria (tenant_id, deleted_by);

CREATE UNIQUE INDEX permission_group_criteria_department_live
  ON public.permission_group_criteria (group_id, department_id) WHERE deleted_at IS NULL AND department_id IS NOT NULL;
CREATE UNIQUE INDEX permission_group_criteria_location_live
  ON public.permission_group_criteria (group_id, location_id) WHERE deleted_at IS NULL AND location_id IS NOT NULL;
CREATE UNIQUE INDEX permission_group_criteria_position_live
  ON public.permission_group_criteria (group_id, position_id) WHERE deleted_at IS NULL AND position_id IS NOT NULL;
CREATE UNIQUE INDEX permission_group_criteria_legal_entity_live
  ON public.permission_group_criteria (group_id, legal_entity_id) WHERE deleted_at IS NULL AND legal_entity_id IS NOT NULL;
CREATE UNIQUE INDEX permission_group_criteria_direct_reports_live
  ON public.permission_group_criteria (group_id) WHERE deleted_at IS NULL AND has_direct_reports;

ALTER TABLE public.permission_group_criteria ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.permission_group_criteria FORCE ROW LEVEL SECURITY;

REVOKE ALL ON public.permission_group_criteria FROM PUBLIC, anon, authenticated, service_role, prisma_app;
GRANT SELECT ON public.permission_group_criteria TO authenticated, prisma_app, service_role;
GRANT INSERT (id, tenant_id, group_id, department_id, location_id, position_id, legal_entity_id, has_direct_reports)
  ON public.permission_group_criteria TO prisma_app;
GRANT UPDATE (deleted_at) ON public.permission_group_criteria TO prisma_app;

-- Read as the groups are read (the whole tenant); written by whoever manages groups.
CREATE POLICY permission_group_criteria_select ON public.permission_group_criteria
  FOR SELECT USING (tenant_id = (SELECT public.requesting_tenant_id()));
CREATE POLICY permission_group_criteria_insert ON public.permission_group_criteria
  FOR INSERT TO authenticated
  WITH CHECK (tenant_id = (SELECT public.requesting_tenant_id())
              AND (SELECT public.rbp_has_permission('admin.manage_permission_groups', 'edit')));
CREATE POLICY permission_group_criteria_update ON public.permission_group_criteria
  FOR UPDATE TO authenticated
  USING (tenant_id = (SELECT public.requesting_tenant_id())
         AND (SELECT public.rbp_has_permission('admin.manage_permission_groups', 'edit')))
  WITH CHECK (tenant_id = (SELECT public.requesting_tenant_id())
              AND (SELECT public.rbp_has_permission('admin.manage_permission_groups', 'edit')));
CREATE POLICY no_hard_delete_authenticated ON public.permission_group_criteria
  AS RESTRICTIVE FOR DELETE TO authenticated USING (false);

CREATE TRIGGER permission_group_criteria_soft_delete BEFORE INSERT OR UPDATE ON public.permission_group_criteria
  FOR EACH ROW EXECUTE FUNCTION public.rbp_soft_delete_guard();

-- A criterion belongs to a live dynamic group that is not the system group; its values never change.
CREATE FUNCTION public.rbp_criteria_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF (NEW.tenant_id, NEW.group_id, NEW.department_id, NEW.location_id, NEW.position_id, NEW.legal_entity_id,
        NEW.has_direct_reports)
       IS DISTINCT FROM
       (OLD.tenant_id, OLD.group_id, OLD.department_id, OLD.location_id, OLD.position_id, OLD.legal_entity_id,
        OLD.has_direct_reports) THEN
      RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'rbp.criteria_frozen';
    END IF;
    RETURN NEW;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.permission_groups pg
                 WHERE pg.tenant_id = NEW.tenant_id AND pg.id = NEW.group_id
                   AND pg.kind = 'dynamic' AND NOT pg.is_system) THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'rbp.criteria_static_group';
  END IF;
  IF EXISTS (SELECT 1 FROM public.permission_groups pg
             WHERE pg.tenant_id = NEW.tenant_id AND pg.id = NEW.group_id AND pg.deleted_at IS NOT NULL) THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'rbp.deactivated';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.rbp_criteria_guard() FROM PUBLIC, anon, authenticated, service_role, prisma_app;

CREATE TRIGGER permission_group_criteria_guard BEFORE INSERT OR UPDATE ON public.permission_group_criteria
  FOR EACH ROW EXECUTE FUNCTION public.rbp_criteria_guard();

-- ── kind: fixed once the group has a grant or a member ────────────────
CREATE FUNCTION public.rbp_group_kind_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF NEW.kind IS DISTINCT FROM OLD.kind AND NOT public.rbp_writer_is_platform()
     AND (EXISTS (SELECT 1 FROM public.group_members gm WHERE gm.tenant_id = OLD.tenant_id AND gm.group_id = OLD.id)
          OR EXISTS (SELECT 1 FROM public.role_grants rg
                     WHERE rg.tenant_id = OLD.tenant_id
                       AND (rg.granted_group_id = OLD.id OR rg.target_group_id = OLD.id))
          OR EXISTS (SELECT 1 FROM public.permission_group_criteria c
                     WHERE c.tenant_id = OLD.tenant_id AND c.group_id = OLD.id)
          OR OLD.is_system) THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'rbp.group_kind_fixed';
  END IF;
  RETURN NEW;
END;
$$;

-- ── Population «Un grupo» ─────────────────────────────────────────────
ALTER TABLE public.role_grants ADD COLUMN target_group_id uuid;
ALTER TABLE public.role_grants ADD CONSTRAINT role_grants_target_group_fkey
  FOREIGN KEY (tenant_id, target_group_id) REFERENCES public.permission_groups (tenant_id, id) ON DELETE CASCADE;
CREATE INDEX idx_role_grants_tenant_id_target_group_id_fk ON public.role_grants (tenant_id, target_group_id);
ALTER TABLE public.role_grants ADD CONSTRAINT role_grants_target_group_iff_group
  CHECK ((target_population = 'group') = (target_group_id IS NOT NULL));

DROP INDEX public.role_grants_live;
CREATE UNIQUE INDEX role_grants_live
  ON public.role_grants (role_id, granted_group_id, target_population,
                         coalesce(target_group_id, '00000000-0000-0000-0000-000000000000'::uuid))
  WHERE deleted_at IS NULL;

-- The guard reads role_grants.target_group_id at run time; the trigger goes here, with the rest of the table's setup.
REVOKE ALL ON FUNCTION public.rbp_group_kind_guard() FROM PUBLIC, anon, authenticated, service_role, prisma_app;
CREATE TRIGGER permission_groups_kind_fixed BEFORE UPDATE OF kind ON public.permission_groups
  FOR EACH ROW EXECUTE FUNCTION public.rbp_group_kind_guard();

-- ── Privileges by column (prisma_app only) ────────────────────────────
GRANT INSERT (kind) ON public.permission_groups TO prisma_app;
GRANT UPDATE (kind) ON public.permission_groups TO prisma_app;
GRANT INSERT (target_group_id) ON public.role_grants TO prisma_app;

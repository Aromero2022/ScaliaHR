-- D66 (Phase 11 PR 5f, section (f) «Workflows»): the closed list of object
-- types that carry a workflow, D59's open decision.
--
--   1. workflow_object_types: one row per type that can start a workflow,
--      with its module. Global, read-only for the app, written only by
--      migrations (and the platform). It starts with the three EC types the
--      app already names (messages.workflowRequestTypes): job information,
--      compensation and personal information.
--   2. workflow_object_type_modules (D64) names a type of a module that can
--      be turned off; from now on that type must be in the list with the
--      same module (a composite FK). The EC types stay out of it, as before:
--      EC cannot be turned off and its CHECK refuses module 'ec'.
--   3. A guard on workflow_definitions: a new definition, or a change of its
--      type, takes a listed type. Stored types do not change: a type a
--      workflow already has on a published or retired version stays valid
--      for its next versions (workflow_new_version copies it), so a workflow
--      created before the list keeps working. The platform's sessions
--      (migrations, seed, restores) are not guarded, as in D63's guards
--      (rbp_writer_is_platform).
-- The editor's free text becomes a choice from this list (the app's zod
-- enum is the same set; workflow-object-types.test.ts compares them).

-- ─── 1. The list ─────────────────────────────────────────────────────────────
CREATE TABLE public.workflow_object_types (
  object_type text PRIMARY KEY CHECK (object_type ~ '^[a-z][a-z0-9_-]{1,62}$'),
  module      public.tenant_module NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT workflow_object_types_module_key UNIQUE (object_type, module)
);

COMMENT ON TABLE public.workflow_object_types IS
  'D66 (PR 5f): the closed list of object types that can start a workflow, with the module each belongs to.';

ALTER TABLE public.workflow_object_types ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.workflow_object_types FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.workflow_object_types FROM PUBLIC, anon, authenticated, service_role, prisma_app;
GRANT SELECT ON public.workflow_object_types TO authenticated, prisma_app, service_role;
CREATE POLICY workflow_object_types_select ON public.workflow_object_types
  FOR SELECT TO authenticated USING (true);
CREATE POLICY workflow_object_types_no_delete ON public.workflow_object_types
  AS RESTRICTIVE FOR DELETE TO authenticated, prisma_app, service_role USING (false);

INSERT INTO public.workflow_object_types (object_type, module) VALUES
  ('ec_job_information', 'ec'),
  ('ec_compensation', 'ec'),
  ('ec_personal_information', 'ec');

-- ─── 2. A type of a module that can be turned off is a listed type ──────────
ALTER TABLE public.workflow_object_type_modules
  ADD CONSTRAINT workflow_object_type_modules_listed_fkey
  FOREIGN KEY (object_type, module) REFERENCES public.workflow_object_types (object_type, module);
-- The primary key (object_type) does not cover the composite key (D25: every FK has its index). A UNIQUE
-- constraint and not a plain index: the pair is unique anyway (object_type is the key), and Prisma's db pull
-- only accepts a foreign key that holds the table's key when its columns are declared unique.
ALTER TABLE public.workflow_object_type_modules
  ADD CONSTRAINT workflow_object_type_modules_listed_key UNIQUE (object_type, module);

-- ─── 3. The guard ────────────────────────────────────────────────────────────
CREATE FUNCTION public.workflow_definitions_object_type_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.object_type IS NOT DISTINCT FROM OLD.object_type THEN
    RETURN NEW;
  END IF;
  IF public.rbp_writer_is_platform() THEN
    RETURN NEW;
  END IF;
  IF EXISTS (SELECT 1 FROM public.workflow_object_types o WHERE o.object_type = NEW.object_type) THEN
    RETURN NEW;
  END IF;
  -- A type stored before the list: the next versions of the same workflow keep it.
  IF EXISTS (
    SELECT 1 FROM public.workflow_definitions d
    WHERE d.tenant_id = NEW.tenant_id AND d.code = NEW.code AND d.object_type = NEW.object_type
      AND d.status IN ('published', 'retired') AND d.id <> NEW.id
  ) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'workflow.object_type_not_listed';
END;
$$;

REVOKE ALL ON FUNCTION public.workflow_definitions_object_type_guard() FROM PUBLIC, anon, authenticated, service_role, prisma_app;

CREATE TRIGGER workflow_definitions_object_type BEFORE INSERT OR UPDATE OF object_type ON public.workflow_definitions
  FOR EACH ROW EXECUTE FUNCTION public.workflow_definitions_object_type_guard();

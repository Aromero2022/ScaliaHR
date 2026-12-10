-- D66 (Phase 11, PR 5f, decision 11): an event reason names the workflow that
-- will approve the changes made with it, by the workflow's code. The column is
-- new and optional (empty: the reason asks no approval); a composite foreign key
-- by tenant makes the database refuse a code with no published version in the
-- reason's tenant, whoever writes. Nothing reads it to start a request yet: the
-- changes that wait for approval are PR 5h's (decision 12).

-- ─── 1. A key for «the published version of this code» ──────────────────────
-- published_code is the code while the version is published and NULL
-- otherwise, so UNIQUE (tenant_id, published_code) is the partial index it
-- replaces (one published version per code, under the same name) and a key a
-- foreign key can reference.

ALTER TABLE public.workflow_definitions
  ADD COLUMN published_code text GENERATED ALWAYS AS (
    CASE WHEN status = 'published'::public.workflow_definition_status THEN code END) STORED;

DROP INDEX public.workflow_definitions_one_published_key;
ALTER TABLE public.workflow_definitions
  ADD CONSTRAINT workflow_definitions_one_published_key UNIQUE (tenant_id, published_code);

-- ─── 2. The reason's workflow ───────────────────────────────────────────────
-- DEFERRABLE INITIALLY IMMEDIATE: every write is checked at once, except inside
-- workflow_publish, which retires the old version before it publishes the new
-- one and defers the check across that swap.

ALTER TABLE public.event_reasons
  ADD COLUMN workflow_code text,
  ADD CONSTRAINT event_reasons_workflow_code_check CHECK (workflow_code ~ '^[a-z][a-z0-9_-]{1,62}$'),
  ADD CONSTRAINT event_reasons_workflow_fkey FOREIGN KEY (tenant_id, workflow_code)
    REFERENCES public.workflow_definitions (tenant_id, published_code)
    DEFERRABLE INITIALLY IMMEDIATE;

CREATE INDEX event_reasons_workflow_idx ON public.event_reasons (tenant_id, workflow_code);

-- «Gestionar datos» writes it under the same policies as the other columns.
GRANT INSERT (workflow_code), UPDATE (workflow_code) ON public.event_reasons TO prisma_app;

-- ─── 3. Publishing a new version keeps the reasons that name its code ───────
-- The body of 20261219000100's workflow_publish; only the SET CONSTRAINTS
-- around the swap are new.

CREATE OR REPLACE FUNCTION public.workflow_publish(p_definition_id uuid, p_expected_updated_at timestamp with time zone)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_session  record;
  v_code     text;
  v_draft    public.workflow_definitions;
  v_retired  integer;
  v_steps    integer;
BEGIN
  SELECT * INTO v_session FROM public.workflow_session();
  IF NOT public.rbp_has_permission('admin.manage_workflows', 'edit') THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'workflow.not_allowed';
  END IF;

  -- Missing and another tenant's give the same answer (D21).
  SELECT d.code INTO v_code FROM public.workflow_definitions d
  WHERE d.tenant_id = v_session.tenant_id AND d.id = p_definition_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'workflow.not_draft';
  END IF;

  PERFORM 1 FROM public.workflow_definitions d
  WHERE d.tenant_id = v_session.tenant_id AND d.code = v_code
  ORDER BY d.version
  FOR UPDATE;

  SELECT * INTO v_draft FROM public.workflow_definitions d
  WHERE d.tenant_id = v_session.tenant_id AND d.id = p_definition_id;
  IF v_draft.status <> 'draft' OR v_draft.deleted_at IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'workflow.not_draft';
  END IF;
  IF v_draft.updated_at IS DISTINCT FROM p_expected_updated_at THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'workflow.draft_changed';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.workflow_definitions d
    WHERE d.tenant_id = v_session.tenant_id AND d.code = v_code
      AND d.status IN ('published', 'retired') AND d.version >= v_draft.version)
  THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'workflow.stale_version';
  END IF;

  SELECT count(*) INTO v_steps FROM public.workflow_steps s
  WHERE s.tenant_id = v_session.tenant_id AND s.definition_id = v_draft.id AND s.deleted_at IS NULL;
  IF v_steps = 0 THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'workflow.empty_definition';
  END IF;

  IF EXISTS (
       -- A person named as approver or as participant who cannot act.
       SELECT 1 FROM public.workflow_steps s
       WHERE s.tenant_id = v_session.tenant_id AND s.definition_id = v_draft.id AND s.deleted_at IS NULL
         AND s.assignee_type = 'person' AND NOT public.workflow_user_can_act(s.tenant_id, s.user_id)
       UNION ALL
       SELECT 1 FROM public.workflow_step_participants p
       JOIN public.workflow_steps s ON s.tenant_id = p.tenant_id AND s.id = p.step_id
       WHERE s.tenant_id = v_session.tenant_id AND s.definition_id = v_draft.id AND s.deleted_at IS NULL
         AND p.deleted_at IS NULL AND p.assignee_type = 'person'
         AND NOT public.workflow_user_can_act(p.tenant_id, p.user_id)
       UNION ALL
       -- An approver role whose grants reach nobody able to act (workflow_resolve_assignees' path).
       SELECT 1 FROM public.workflow_steps s
       WHERE s.tenant_id = v_session.tenant_id AND s.definition_id = v_draft.id AND s.deleted_at IS NULL
         AND s.assignee_type = 'rbp_role'
         AND NOT EXISTS (
           SELECT 1 FROM public.role_grants rg
           JOIN public.permission_roles pr ON pr.tenant_id = rg.tenant_id AND pr.id = rg.role_id AND pr.deleted_at IS NULL
           JOIN public.permission_groups pg ON pg.tenant_id = rg.tenant_id AND pg.id = rg.granted_group_id AND pg.deleted_at IS NULL
           JOIN public.group_members gm ON gm.tenant_id = rg.tenant_id AND gm.group_id = rg.granted_group_id AND gm.deleted_at IS NULL
           WHERE rg.tenant_id = s.tenant_id AND rg.role_id = s.role_id AND rg.deleted_at IS NULL
             AND public.workflow_user_can_act(gm.tenant_id, gm.user_id))
       UNION ALL
       -- An approver group with nobody able to act.
       SELECT 1 FROM public.workflow_steps s
       WHERE s.tenant_id = v_session.tenant_id AND s.definition_id = v_draft.id AND s.deleted_at IS NULL
         AND s.assignee_type = 'dynamic_group'
         AND NOT EXISTS (
           SELECT 1 FROM public.group_members gm
           JOIN public.permission_groups pg ON pg.tenant_id = gm.tenant_id AND pg.id = gm.group_id AND pg.deleted_at IS NULL
           WHERE gm.tenant_id = s.tenant_id AND gm.group_id = s.group_id AND gm.deleted_at IS NULL
             AND public.workflow_user_can_act(gm.tenant_id, gm.user_id)))
  THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'workflow.invalid_assignee';
  END IF;

  -- Retire first: one published version per code (workflow_definitions_one_published_key).
  -- Between the two updates the code has no published version, so the reasons
  -- that name it are checked once the new one is published.
  SET CONSTRAINTS public.event_reasons_workflow_fkey DEFERRED;
  UPDATE public.workflow_definitions d SET status = 'retired', retired_at = now()
  WHERE d.tenant_id = v_session.tenant_id AND d.code = v_code AND d.status = 'published'
  RETURNING d.version INTO v_retired;
  UPDATE public.workflow_definitions d SET status = 'published', published_at = now()
  WHERE d.tenant_id = v_session.tenant_id AND d.id = v_draft.id;
  SET CONSTRAINTS public.event_reasons_workflow_fkey IMMEDIATE;

  PERFORM public.write_audit_log(
    v_session.tenant_id, v_session.actor_id, 'WORKFLOW_PUBLISHED', 'workflow_definition', v_draft.id::text,
    jsonb_build_object('code', v_code, 'version', v_draft.version, 'retired_version', v_retired, 'steps', v_steps));
  RETURN v_draft.version;
END;
$function$;

-- ─── 4. The field in the framework's registry ───────────────────────────────
-- A new data type, «workflow»: the value is a workflow's code, offered from the
-- tenant's published workflows. «Gestionar datos», its CSV and the transport
-- package carry it like any other field.

ALTER TABLE public.mdf_fields
  DROP CONSTRAINT mdf_fields_type_check,
  ADD CONSTRAINT mdf_fields_type_check CHECK (data_type = ANY (ARRAY[
    'text', 'integer', 'decimal', 'boolean', 'date', 'picklist', 'object', 'translatable', 'workflow']));

INSERT INTO public.mdf_fields (object_code, field_code, column_name, data_type, base_required, updatable, sensitive, sort_order)
VALUES ('event_reason', 'workflow', 'workflow_code', 'workflow', false, true, false, 20);

-- ─── 5. The codes a reason may name ─────────────────────────────────────────
-- The tenant's published workflows, code and name: the options of the field,
-- the CSV's and the transport's check. Whoever manages event reasons reads
-- them without reading the workflow configuration (its policies ask
-- admin.manage_workflows), and so does whoever manages the workflows
-- (admin.manage_workflows, view or edit); anyone else gets no rows.

CREATE FUNCTION public.workflow_published_codes()
 RETURNS TABLE (code text, name text)
 LANGUAGE sql
 STABLE
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
  SELECT d.code, d.name
  FROM public.workflow_definitions d
  WHERE d.tenant_id = (SELECT public.requesting_tenant_id())
    AND d.status = 'published'
    AND (    (SELECT public.rbp_has_permission('ec.manage_event_reasons', 'view'))
          OR (SELECT public.rbp_has_permission('ec.manage_event_reasons', 'edit'))
          OR (SELECT public.rbp_has_permission('admin.manage_workflows', 'view'))
          OR (SELECT public.rbp_has_permission('admin.manage_workflows', 'edit')))
  ORDER BY d.name, d.code;
$function$;

REVOKE ALL ON FUNCTION public.workflow_published_codes() FROM PUBLIC, anon, authenticated, service_role, prisma_app;
GRANT EXECUTE ON FUNCTION public.workflow_published_codes() TO authenticated, prisma_app;

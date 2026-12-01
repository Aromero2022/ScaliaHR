-- D59 (Phase 10, PR 6): workflow configuration in Admin Center.
--
-- What this migration decides:
--   1. Drafts are written only by the app's Server Actions (prisma_app, with
--      the session's claims, under the draft-only policies of
--      20261130010000_d59_workflow_model.sql): the Data API (authenticated) keeps SELECT and loses
--      INSERT and UPDATE on the three configuration tables, so no draft is
--      written without zod, the write limiter and its audit entry. A code,
--      its version and its object type are fixed once created.
--   2. One live draft per code.
--   3. A published or retired version is immutable for every role, the
--      table's owner and SECURITY DEFINER functions included: two guard
--      functions (three triggers) refuse any write to a route whose
--      definition is not a live draft, and any change to a definition that
--      is not a draft other than retiring a published one. This amends D59's
--      "serialized from the writer's side": the route guard locks its
--      definition FOR SHARE, which waits for a publish in progress.
--   4. workflow_new_version(code) copies the published version into a new
--      draft; workflow_publish(id, expected updated_at) validates a draft,
--      retires the published version and publishes the draft in one
--      transaction. Both check the tenant and admin.manage_config (edit),
--      write their audit entry and are executable by prisma_app only.
--   Requests keep the version they started with: workflow_requests pins its
--   definition_id, and the engine reads a request's steps by that id.

-- ─── 1. The Data API reads; only the app's role writes ──────────────────────
REVOKE INSERT, UPDATE ON public.workflow_definitions, public.workflow_steps, public.workflow_step_participants
  FROM authenticated;
REVOKE UPDATE (code, version, object_type) ON public.workflow_definitions FROM prisma_app;

-- ─── 2. One live draft per code ─────────────────────────────────────────────
CREATE UNIQUE INDEX workflow_definitions_one_draft_key
  ON public.workflow_definitions (tenant_id, code) WHERE status = 'draft' AND deleted_at IS NULL;

-- ─── 3. Guards: only a live draft's route changes ──────────────────────────
-- A step or a participant is written only while its definition is a live
-- draft. The definition is locked FOR SHARE, so a publish (FOR UPDATE) waits
-- for the write, and a write waits for a publish.
CREATE FUNCTION public.workflow_route_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_definition_id uuid;
  v_status        public.workflow_definition_status;
  v_deleted_at    timestamptz;
BEGIN
  IF TG_TABLE_NAME = 'workflow_steps' THEN
    v_definition_id := NEW.definition_id;
  ELSE
    SELECT s.definition_id INTO v_definition_id
    FROM public.workflow_steps s
    WHERE s.tenant_id = NEW.tenant_id AND s.id = NEW.step_id;
  END IF;
  SELECT d.status, d.deleted_at INTO v_status, v_deleted_at
  FROM public.workflow_definitions d
  WHERE d.tenant_id = NEW.tenant_id AND d.id = v_definition_id
  FOR SHARE;
  IF NOT FOUND OR v_status <> 'draft' OR v_deleted_at IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'workflow.not_draft';
  END IF;
  RETURN NEW;
END;
$$;

-- A draft changes freely (under its policies); a definition that is not a
-- draft only goes from published to retired, and nothing else of it changes.
CREATE FUNCTION public.workflow_definition_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF OLD.status = 'draft' THEN
    RETURN NEW;
  END IF;
  IF OLD.status = 'published' AND NEW.status = 'retired'
     AND (NEW.id, NEW.tenant_id, NEW.code, NEW.version, NEW.name, NEW.description, NEW.object_type,
          NEW.published_at, NEW.created_at, NEW.deleted_at)
         IS NOT DISTINCT FROM
         (OLD.id, OLD.tenant_id, OLD.code, OLD.version, OLD.name, OLD.description, OLD.object_type,
          OLD.published_at, OLD.created_at, OLD.deleted_at)
  THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'workflow.not_draft';
END;
$$;

CREATE TRIGGER workflow_steps_route_guard BEFORE INSERT OR UPDATE ON public.workflow_steps
  FOR EACH ROW EXECUTE FUNCTION public.workflow_route_guard();
CREATE TRIGGER workflow_step_participants_route_guard BEFORE INSERT OR UPDATE ON public.workflow_step_participants
  FOR EACH ROW EXECUTE FUNCTION public.workflow_route_guard();
CREATE TRIGGER workflow_definitions_guard BEFORE UPDATE ON public.workflow_definitions
  FOR EACH ROW EXECUTE FUNCTION public.workflow_definition_guard();

REVOKE ALL ON FUNCTION public.workflow_route_guard() FROM PUBLIC, anon, authenticated, service_role, prisma_app;
REVOKE ALL ON FUNCTION public.workflow_definition_guard() FROM PUBLIC, anon, authenticated, service_role, prisma_app;

-- ─── 4. A new draft from the published version ─────────────────────────────
-- Every row of the code is locked in version order, the same order as
-- workflow_publish, so the two never wait on each other in a cycle. The new
-- version is one more than any the code ever had, deleted drafts included:
-- a number names one row for good (audit entries cite it).
CREATE FUNCTION public.workflow_new_version(p_code text)
RETURNS uuid
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_session   record;
  v_source    public.workflow_definitions;
  v_version   integer;
  v_draft_id  uuid;
  v_step      public.workflow_steps;
  v_new_step  uuid;
BEGIN
  SELECT * INTO v_session FROM public.workflow_session();
  IF NOT public.rbp_has_permission('admin.manage_config', 'edit') THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'workflow.not_allowed';
  END IF;

  PERFORM 1 FROM public.workflow_definitions d
  WHERE d.tenant_id = v_session.tenant_id AND d.code = p_code
  ORDER BY d.version
  FOR UPDATE;

  SELECT * INTO v_source FROM public.workflow_definitions d
  WHERE d.tenant_id = v_session.tenant_id AND d.code = p_code AND d.status = 'published' AND d.deleted_at IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'workflow.no_published_version';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.workflow_definitions d
    WHERE d.tenant_id = v_session.tenant_id AND d.code = p_code AND d.status = 'draft' AND d.deleted_at IS NULL)
  THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'workflow.draft_exists';
  END IF;

  SELECT max(d.version) + 1 INTO v_version FROM public.workflow_definitions d
  WHERE d.tenant_id = v_session.tenant_id AND d.code = p_code;

  INSERT INTO public.workflow_definitions (tenant_id, code, version, name, description, object_type)
  VALUES (v_session.tenant_id, v_source.code, v_version, v_source.name, v_source.description, v_source.object_type)
  RETURNING id INTO v_draft_id;

  FOR v_step IN
    SELECT * FROM public.workflow_steps s
    WHERE s.tenant_id = v_session.tenant_id AND s.definition_id = v_source.id AND s.deleted_at IS NULL
    ORDER BY s.position
  LOOP
    INSERT INTO public.workflow_steps (tenant_id, definition_id, position, assignee_type, role_id, group_id, user_id)
    VALUES (v_session.tenant_id, v_draft_id, v_step.position, v_step.assignee_type, v_step.role_id, v_step.group_id, v_step.user_id)
    RETURNING id INTO v_new_step;
    INSERT INTO public.workflow_step_participants (tenant_id, step_id, participant_role, assignee_type, role_id, group_id, user_id)
    SELECT v_session.tenant_id, v_new_step, p.participant_role, p.assignee_type, p.role_id, p.group_id, p.user_id
    FROM public.workflow_step_participants p
    WHERE p.tenant_id = v_session.tenant_id AND p.step_id = v_step.id AND p.deleted_at IS NULL;
  END LOOP;

  PERFORM public.write_audit_log(
    v_session.tenant_id, v_session.actor_id, 'WORKFLOW_DRAFT_CREATED', 'workflow_definition', v_draft_id::text,
    jsonb_build_object('code', v_source.code, 'version', v_version, 'from_version', v_source.version));
  RETURN v_draft_id;
END;
$$;

-- ─── 5. Publishing a draft ─────────────────────────────────────────────────
-- What makes a draft complete for the engine, checked under the lock: at
-- least one live step; a version above every published or retired one of
-- its code; every person named on a live step (approver or participant) able
-- to act; every approver role granted to a group with a member able to act,
-- and every approver group with a member able to act (the population of a
-- role's grant depends on the subject and is checked when a request starts). The two managers depend on the subject and are checked
-- when a request starts (workflow.no_assignee). expected_updated_at is the
-- draft the administrator reviewed: any change since then refuses.
CREATE FUNCTION public.workflow_publish(p_definition_id uuid, p_expected_updated_at timestamptz)
RETURNS integer
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_session  record;
  v_code     text;
  v_draft    public.workflow_definitions;
  v_retired  integer;
  v_steps    integer;
BEGIN
  SELECT * INTO v_session FROM public.workflow_session();
  IF NOT public.rbp_has_permission('admin.manage_config', 'edit') THEN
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
           JOIN public.group_members gm ON gm.tenant_id = rg.tenant_id AND gm.group_id = rg.granted_group_id
           WHERE rg.tenant_id = s.tenant_id AND rg.role_id = s.role_id
             AND public.workflow_user_can_act(gm.tenant_id, gm.user_id))
       UNION ALL
       -- An approver group with nobody able to act.
       SELECT 1 FROM public.workflow_steps s
       WHERE s.tenant_id = v_session.tenant_id AND s.definition_id = v_draft.id AND s.deleted_at IS NULL
         AND s.assignee_type = 'dynamic_group'
         AND NOT EXISTS (
           SELECT 1 FROM public.group_members gm
           WHERE gm.tenant_id = s.tenant_id AND gm.group_id = s.group_id
             AND public.workflow_user_can_act(gm.tenant_id, gm.user_id)))
  THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'workflow.invalid_assignee';
  END IF;

  -- Retire first: one published version per code (workflow_definitions_one_published_key).
  UPDATE public.workflow_definitions d SET status = 'retired', retired_at = now()
  WHERE d.tenant_id = v_session.tenant_id AND d.code = v_code AND d.status = 'published'
  RETURNING d.version INTO v_retired;
  UPDATE public.workflow_definitions d SET status = 'published', published_at = now()
  WHERE d.tenant_id = v_session.tenant_id AND d.id = v_draft.id;

  PERFORM public.write_audit_log(
    v_session.tenant_id, v_session.actor_id, 'WORKFLOW_PUBLISHED', 'workflow_definition', v_draft.id::text,
    jsonb_build_object('code', v_code, 'version', v_draft.version, 'retired_version', v_retired, 'steps', v_steps));
  RETURN v_draft.version;
END;
$$;

REVOKE ALL ON FUNCTION public.workflow_new_version(text) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.workflow_publish(uuid, timestamptz) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.workflow_new_version(text) TO prisma_app;
GRANT EXECUTE ON FUNCTION public.workflow_publish(uuid, timestamptz) TO prisma_app;

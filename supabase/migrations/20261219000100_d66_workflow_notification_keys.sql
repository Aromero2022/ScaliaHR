-- D66 (Phase 11 PR 5f, decision 6 of section (f)): admin.manage_config is
-- split. Two new keys, each with levels view and edit, category admin, module
-- platform and requires_admin_center:
--   admin.manage_workflows      the workflow configuration of Admin Center
--                               (definitions, steps, participants, new version
--                               and publish) and, from this PR, the
--                               reassignment of a stalled step;
--   admin.manage_notifications  the company's notification defaults
--                               («Avisos de la empresa»); PR 5g adds the
--                               templates under the same key.
-- admin.manage_config keeps «Límites de solicitudes» (tenant_rate_limits) and
-- «Configuración del sistema», and keeps its single level, edit.
--
-- Nobody loses access (the condition of decision 6): in this one migration,
-- so in one transaction, every live role that holds admin.manage_config at a
-- level receives both new keys at that same level, custom roles included,
-- before the policies and functions below stop asking for admin.manage_config.
-- create-tenant.ts and seed.sql seed new tenants the same way. Those roles
-- already hold admin_center.access (admin.manage_config requires the Admin
-- Center), so RBP safeguard 4 still holds; the check at the end proves both.
--
-- Levels: reading the workflow configuration asks view or edit (as
-- admin.manage_object_config does since 5e); writing it asks edit. The
-- notification defaults keep the level they asked before (edit) for writes,
-- and every member of the tenant still reads them (their select policy does
-- not change); the view level of admin.manage_notifications is PR 5g's.

-- ─── 1. The keys ─────────────────────────────────────────────────────────────

INSERT INTO public.rbp_permission_catalog (key, action, module, category, requires_admin_center, sensitive) VALUES
  ('admin.manage_workflows',     'view', 'platform', 'admin', true, false),
  ('admin.manage_workflows',     'edit', 'platform', 'admin', true, false),
  ('admin.manage_notifications', 'view', 'platform', 'admin', true, false),
  ('admin.manage_notifications', 'edit', 'platform', 'admin', true, false);

-- backfill:begin
INSERT INTO public.role_permissions (tenant_id, role_id, permission_key, action)
SELECT DISTINCT rp.tenant_id, rp.role_id, k.key, rp.action
FROM public.role_permissions rp
JOIN public.permission_roles pr ON pr.id = rp.role_id AND pr.tenant_id = rp.tenant_id AND pr.deleted_at IS NULL
CROSS JOIN (VALUES ('admin.manage_workflows'), ('admin.manage_notifications')) AS k (key)
WHERE rp.permission_key = 'admin.manage_config'
  AND rp.deleted_at IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM public.role_permissions mine
    WHERE mine.role_id = rp.role_id AND mine.permission_key = k.key
      AND mine.action = rp.action AND mine.deleted_at IS NULL
  );
-- backfill:end

-- ─── 2. The workflow configuration asks admin.manage_workflows ───────────────
-- The same expressions as before (20261130010000, 20261130030000), with the
-- new key: view or edit to read, edit to write.

ALTER POLICY workflow_definitions_select ON public.workflow_definitions
  USING (tenant_id = (SELECT public.requesting_tenant_id())
    AND ((SELECT public.rbp_has_permission('admin.manage_workflows', 'view'))
      OR (SELECT public.rbp_has_permission('admin.manage_workflows', 'edit'))
      OR id IN (
        SELECT r.definition_id FROM public.workflow_requests r
        WHERE r.tenant_id = (SELECT public.requesting_tenant_id()))));

ALTER POLICY workflow_definitions_insert ON public.workflow_definitions
  WITH CHECK (tenant_id = (SELECT public.requesting_tenant_id())
    AND (SELECT public.rbp_has_permission('admin.manage_workflows', 'edit'))
    AND status = 'draft' AND deleted_at IS NULL);

ALTER POLICY workflow_definitions_update ON public.workflow_definitions
  USING (tenant_id = (SELECT public.requesting_tenant_id())
    AND (SELECT public.rbp_has_permission('admin.manage_workflows', 'edit'))
    AND status = 'draft' AND deleted_at IS NULL)
  WITH CHECK (tenant_id = (SELECT public.requesting_tenant_id())
    AND (SELECT public.rbp_has_permission('admin.manage_workflows', 'edit'))
    AND status = 'draft');

ALTER POLICY workflow_steps_select ON public.workflow_steps
  USING (tenant_id = (SELECT public.requesting_tenant_id())
    AND ((SELECT public.rbp_has_permission('admin.manage_workflows', 'view'))
      OR (SELECT public.rbp_has_permission('admin.manage_workflows', 'edit'))));

ALTER POLICY workflow_steps_insert ON public.workflow_steps
  WITH CHECK (tenant_id = (SELECT public.requesting_tenant_id())
    AND (SELECT public.rbp_has_permission('admin.manage_workflows', 'edit'))
    AND deleted_at IS NULL
    AND EXISTS (
      SELECT 1 FROM public.workflow_definitions d
      WHERE d.tenant_id = workflow_steps.tenant_id AND d.id = workflow_steps.definition_id
        AND d.status = 'draft' AND d.deleted_at IS NULL));

ALTER POLICY workflow_steps_update ON public.workflow_steps
  USING (tenant_id = (SELECT public.requesting_tenant_id())
    AND (SELECT public.rbp_has_permission('admin.manage_workflows', 'edit'))
    AND deleted_at IS NULL
    AND EXISTS (
      SELECT 1 FROM public.workflow_definitions d
      WHERE d.tenant_id = workflow_steps.tenant_id AND d.id = workflow_steps.definition_id
        AND d.status = 'draft' AND d.deleted_at IS NULL))
  WITH CHECK (tenant_id = (SELECT public.requesting_tenant_id())
    AND (SELECT public.rbp_has_permission('admin.manage_workflows', 'edit'))
    AND EXISTS (
      SELECT 1 FROM public.workflow_definitions d
      WHERE d.tenant_id = workflow_steps.tenant_id AND d.id = workflow_steps.definition_id
        AND d.status = 'draft' AND d.deleted_at IS NULL));

ALTER POLICY workflow_step_participants_select ON public.workflow_step_participants
  USING (tenant_id = (SELECT public.requesting_tenant_id())
    AND ((SELECT public.rbp_has_permission('admin.manage_workflows', 'view'))
      OR (SELECT public.rbp_has_permission('admin.manage_workflows', 'edit'))));

ALTER POLICY workflow_step_participants_insert ON public.workflow_step_participants
  WITH CHECK (tenant_id = (SELECT public.requesting_tenant_id())
    AND (SELECT public.rbp_has_permission('admin.manage_workflows', 'edit'))
    AND deleted_at IS NULL
    AND EXISTS (
      SELECT 1 FROM public.workflow_steps s
      JOIN public.workflow_definitions d ON d.tenant_id = s.tenant_id AND d.id = s.definition_id
      WHERE s.tenant_id = workflow_step_participants.tenant_id AND s.id = workflow_step_participants.step_id
        AND s.deleted_at IS NULL AND d.status = 'draft' AND d.deleted_at IS NULL));

ALTER POLICY workflow_step_participants_update ON public.workflow_step_participants
  USING (tenant_id = (SELECT public.requesting_tenant_id())
    AND (SELECT public.rbp_has_permission('admin.manage_workflows', 'edit'))
    AND deleted_at IS NULL
    AND EXISTS (
      SELECT 1 FROM public.workflow_steps s
      JOIN public.workflow_definitions d ON d.tenant_id = s.tenant_id AND d.id = s.definition_id
      WHERE s.tenant_id = workflow_step_participants.tenant_id AND s.id = workflow_step_participants.step_id
        AND s.deleted_at IS NULL AND d.status = 'draft' AND d.deleted_at IS NULL))
  WITH CHECK (tenant_id = (SELECT public.requesting_tenant_id())
    AND (SELECT public.rbp_has_permission('admin.manage_workflows', 'edit'))
    AND EXISTS (
      SELECT 1 FROM public.workflow_steps s
      JOIN public.workflow_definitions d ON d.tenant_id = s.tenant_id AND d.id = s.definition_id
      WHERE s.tenant_id = workflow_step_participants.tenant_id AND s.id = workflow_step_participants.step_id
        AND s.deleted_at IS NULL AND d.status = 'draft' AND d.deleted_at IS NULL));

-- workflow_new_version and workflow_publish: the bodies of 20261201010000 and
-- 20261207000300, with the new key (edit). Nothing else changes.
CREATE OR REPLACE FUNCTION public.workflow_new_version(p_code text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_session   record;
  v_source    public.workflow_definitions;
  v_version   integer;
  v_draft_id  uuid;
  v_step      public.workflow_steps;
  v_new_step  uuid;
BEGIN
  SELECT * INTO v_session FROM public.workflow_session();
  IF NOT public.rbp_has_permission('admin.manage_workflows', 'edit') THEN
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
$function$;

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
$function$;

-- ─── 3. The notification defaults ask admin.manage_notifications ─────────────
-- A person's own rows are theirs, as before; the company's rows (user_id NULL)
-- ask admin.manage_notifications (edit) instead of admin.manage_config.

ALTER POLICY notification_preferences_insert ON public.notification_preferences
  WITH CHECK (tenant_id = (SELECT public.requesting_tenant_id())
    AND (user_id = (SELECT public.current_app_user_id())
      OR (user_id IS NULL AND (SELECT public.rbp_has_permission('admin.manage_notifications', 'edit')))));

ALTER POLICY notification_preferences_update ON public.notification_preferences
  USING (tenant_id = (SELECT public.requesting_tenant_id())
    AND (user_id = (SELECT public.current_app_user_id())
      OR (user_id IS NULL AND (SELECT public.rbp_has_permission('admin.manage_notifications', 'edit')))))
  WITH CHECK (tenant_id = (SELECT public.requesting_tenant_id())
    AND (user_id = (SELECT public.current_app_user_id())
      OR (user_id IS NULL AND (SELECT public.rbp_has_permission('admin.manage_notifications', 'edit')))));

-- ─── 4. The proof ────────────────────────────────────────────────────────────
-- Every live role that holds admin.manage_config at a level holds both new keys
-- at it; no policy or function of the workflow configuration or of the
-- notification defaults still asks admin.manage_config; and safeguard 4 holds.

DO $$
DECLARE
  v_missing text;
  v_left text;
  v_bad text;
BEGIN
  SELECT string_agg(rp.tenant_id::text || ' ' || pr.name || ': ' || k.key || ' ' || rp.action::text, '; ')
  INTO v_missing
  FROM public.role_permissions rp
  JOIN public.permission_roles pr ON pr.id = rp.role_id AND pr.tenant_id = rp.tenant_id AND pr.deleted_at IS NULL
  CROSS JOIN (VALUES ('admin.manage_workflows'), ('admin.manage_notifications')) AS k (key)
  WHERE rp.permission_key = 'admin.manage_config' AND rp.deleted_at IS NULL
    AND NOT EXISTS (
      SELECT 1 FROM public.role_permissions mine
      WHERE mine.role_id = rp.role_id AND mine.permission_key = k.key
        AND mine.action = rp.action AND mine.deleted_at IS NULL
    );
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION 'D66: roles with admin.manage_config and without its new keys: %', v_missing;
  END IF;

  SELECT string_agg(p.tablename || '.' || p.policyname, ', ')
  INTO v_left
  FROM pg_policies p
  WHERE p.schemaname = 'public'
    AND p.tablename IN ('workflow_definitions', 'workflow_steps', 'workflow_step_participants', 'notification_preferences')
    AND (coalesce(p.qual, '') || coalesce(p.with_check, '')) LIKE '%admin.manage_config%';
  IF v_left IS NOT NULL THEN
    RAISE EXCEPTION 'D66: policies that still ask admin.manage_config: %', v_left;
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_proc f JOIN pg_namespace n ON n.oid = f.pronamespace
    WHERE n.nspname = 'public' AND f.prokind = 'f' AND f.proname LIKE 'workflow\_%'
      -- The planner may evaluate this before prokind: pg_get_functiondef() refuses an aggregate.
      AND CASE WHEN f.prokind = 'f' THEN pg_get_functiondef(f.oid) LIKE '%admin.manage_config%' ELSE false END)
  THEN
    RAISE EXCEPTION 'D66: a workflow function still asks admin.manage_config';
  END IF;

  SELECT string_agg(pr.tenant_id::text || ' ' || pr.name || ': ' || public.rbp_hub_access_violation(pr.tenant_id, pr.id), '; ')
  INTO v_bad
  FROM public.permission_roles pr
  WHERE pr.deleted_at IS NULL AND public.rbp_hub_access_violation(pr.tenant_id, pr.id) IS NOT NULL;
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'D66: roles with an Admin Center key and no admin_center.access: %', v_bad;
  END IF;
END;
$$;

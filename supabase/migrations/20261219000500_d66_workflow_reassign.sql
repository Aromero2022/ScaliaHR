-- D66 (Phase 11, PR 5f): the administrator reassigns a stalled step. A step is
-- stalled when its request is pending and none of the step's live approvers can
-- act (workflow_user_can_act: an ACTIVE person with an account; ON_LEAVE,
-- INACTIVE and TERMINATED cannot). Whoever holds admin.manage_workflows reads
-- the tenant's stalled requests; with edit and AAL2 they name one person who
-- can act, the step's approvers are released and that person approves in their
-- place. The request's participants see it in its history, and the audit
-- records it. A request whose module is off stays frozen (D64): it is not
-- listed and cannot be reassigned.

-- ─── 1. The history's rules for the new action ──────────────────────────────
-- Like a delegation it names the person who now approves; unlike one, the
-- administrator is not one of the step's assignees.

ALTER TABLE public.workflow_actions
  DROP CONSTRAINT workflow_actions_delegate,
  ADD CONSTRAINT workflow_actions_delegate
    CHECK ((action IN ('delegate', 'reassign')) = (delegate_to_user_id IS NOT NULL)),
  DROP CONSTRAINT workflow_actions_assignee_capacity,
  ADD CONSTRAINT workflow_actions_assignee_capacity CHECK (
    CASE
      WHEN action IN ('approve', 'reject', 'send_back', 'delegate') THEN assignee_id IS NOT NULL
      WHEN action IN ('submit', 'cancel', 'reassign') THEN assignee_id IS NULL
      ELSE true
    END);

-- ─── 2. The stalled requests ────────────────────────────────────────────────
-- workflow_requests' policies show a request to its participants only, so the
-- administrator reads the stalled ones through this function: admin.manage_workflows
-- (view or edit) in the session's tenant, and nothing for anyone else. A request
-- about the administrator, or that they started, is not listed: someone else
-- gives its step (segregation of duties, as workflow_reassign refuses it).

CREATE FUNCTION public.workflow_stalled_requests()
 RETURNS TABLE (
   request_id uuid,
   workflow_code text,
   workflow_name text,
   object_type text,
   subject_name text,
   initiator_name text,
   step_number integer,
   waiting_since timestamp with time zone,
   approvers text[])
 LANGUAGE sql
 STABLE
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
  SELECT r.id,
         d.code,
         d.name,
         r.object_type,
         btrim(s.first_name || ' ' || s.last_name),
         btrim(i.first_name || ' ' || i.last_name),
         -- The step's place in its route (1, 2, …), as «Tomar acción» shows it, not its position (10, 20, …).
         (SELECT count(*)::integer FROM public.workflow_steps s
          WHERE s.tenant_id = r.tenant_id AND s.definition_id = r.definition_id AND s.deleted_at IS NULL
            AND s.position <= r.current_step_position),
         -- Since the step's approvers were named (entering the step, or a later delegation or reassignment).
         coalesce((SELECT max(a.created_at) FROM public.workflow_request_assignees a
                   WHERE a.tenant_id = r.tenant_id AND a.request_id = r.id AND a.step_position = r.current_step_position
                     AND a.kind = 'approver'), r.updated_at),
         ARRAY(
           SELECT btrim(u.first_name || ' ' || u.last_name)
           FROM public.workflow_request_assignees a
           JOIN public.users u ON u.tenant_id = a.tenant_id AND u.id = a.user_id
           WHERE a.tenant_id = r.tenant_id AND a.request_id = r.id AND a.step_position = r.current_step_position
             AND a.released_at IS NULL AND a.kind = 'approver'
           ORDER BY 1)
  FROM public.workflow_requests r
  JOIN public.workflow_definitions d ON d.tenant_id = r.tenant_id AND d.id = r.definition_id
  JOIN public.users s ON s.tenant_id = r.tenant_id AND s.id = r.subject_user_id
  JOIN public.users i ON i.tenant_id = r.tenant_id AND i.id = r.initiator_user_id
  WHERE r.tenant_id = (SELECT public.requesting_tenant_id())
    AND ((SELECT public.rbp_has_permission('admin.manage_workflows', 'view'))
         OR (SELECT public.rbp_has_permission('admin.manage_workflows', 'edit')))
    AND r.status = 'pending'
    AND (SELECT public.current_app_user_id()) NOT IN (r.subject_user_id, r.initiator_user_id)
    AND public.workflow_object_type_active(r.tenant_id, r.object_type)
    AND NOT EXISTS (
      SELECT 1 FROM public.workflow_request_assignees a
      WHERE a.tenant_id = r.tenant_id AND a.request_id = r.id AND a.step_position = r.current_step_position
        AND a.released_at IS NULL AND a.kind = 'approver'
        AND public.workflow_user_can_act(a.tenant_id, a.user_id))
  ORDER BY 8, 1;
$function$;

REVOKE ALL ON FUNCTION public.workflow_stalled_requests() FROM PUBLIC, anon, authenticated, service_role, prisma_app;
GRANT EXECUTE ON FUNCTION public.workflow_stalled_requests() TO authenticated, prisma_app;

-- ─── 3. The reassignment ────────────────────────────────────────────────────
-- The same rules as a delegation for the person named (engine's
-- workflow_delegate): someone who can act, neither the request's subject nor its
-- initiator, nor the administrator. The administrator does not reassign a
-- request about themselves or that they started (workflow.not_allowed). Every
-- live approver of the step is released (none of them can act), contributors
-- and CC stay, and the person named is notified as a new approver.

CREATE FUNCTION public.workflow_reassign(p_request_id uuid, p_to_user_id uuid, p_comment text DEFAULT NULL)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_session  record;
  v_request  public.workflow_requests;
  v_released integer;
BEGIN
  SELECT * INTO v_session FROM public.workflow_session();
  IF NOT public.rbp_has_permission('admin.manage_workflows', 'edit') OR NOT public.requesting_aal2() THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'workflow.not_allowed';
  END IF;
  v_request := public.workflow_lock_request(v_session.tenant_id, p_request_id);
  IF v_session.actor_id IN (v_request.subject_user_id, v_request.initiator_user_id) THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'workflow.not_allowed';
  END IF;
  IF v_request.status <> 'pending' THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'workflow.invalid_state';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.workflow_request_assignees a
    WHERE a.tenant_id = v_session.tenant_id AND a.request_id = v_request.id
      AND a.step_position = v_request.current_step_position AND a.released_at IS NULL
      AND a.kind = 'approver' AND public.workflow_user_can_act(a.tenant_id, a.user_id))
  THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'workflow.not_stalled';
  END IF;
  IF p_to_user_id IS NULL
     OR p_to_user_id IN (v_session.actor_id, v_request.subject_user_id, v_request.initiator_user_id)
     OR NOT public.workflow_user_can_act(v_session.tenant_id, p_to_user_id)
  THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'workflow.invalid_reassign';
  END IF;

  PERFORM public.workflow_log(v_session.tenant_id, v_request, 'reassign', v_session.actor_id, NULL, p_comment, p_to_user_id);
  UPDATE public.workflow_request_assignees a SET released_at = now()
  WHERE a.tenant_id = v_session.tenant_id AND a.request_id = v_request.id
    AND a.step_position = v_request.current_step_position AND a.released_at IS NULL AND a.kind = 'approver';
  GET DIAGNOSTICS v_released = ROW_COUNT;
  INSERT INTO public.workflow_request_assignees (tenant_id, request_id, step_position, kind, assignee_type, user_id)
  VALUES (v_session.tenant_id, v_request.id, v_request.current_step_position, 'approver', 'person', p_to_user_id);
  PERFORM public.workflow_notify(v_session.tenant_id, v_request.id, p_to_user_id, 'workflow.assigned');
  PERFORM public.write_audit_log(
    v_session.tenant_id, v_session.actor_id, 'WORKFLOW_STEP_REASSIGNED', 'workflow_request', v_request.id::text,
    jsonb_build_object('step', v_request.current_step_position, 'to_user_id', p_to_user_id, 'released', v_released));
END;
$function$;

REVOKE ALL ON FUNCTION public.workflow_reassign(uuid, uuid, text) FROM PUBLIC, anon, authenticated, service_role, prisma_app;
GRANT EXECUTE ON FUNCTION public.workflow_reassign(uuid, uuid, text) TO prisma_app;

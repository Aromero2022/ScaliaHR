-- D59 — Reads for the inbox «Mis pendientes» (Phase 10, PR 3)
--
-- Who reads a request, its log and its assignments, always within the
-- session's tenant:
--   - its initiator;
--   - everyone who was assigned to one of its steps as approver or
--     contributor, while the step is live and afterwards (a delegator keeps
--     the read through the released row; a delegate has it from the
--     delegation on);
--   - its CC: the request row (state, step, dates) and their own
--     assignment rows only, never the log, whose comments are free text.
-- Nobody else: not the subject unless they started it, not an assignee of a
-- step the request has not reached, not an administrator, not another
-- tenant. The engine (PR 2) still writes every row; nothing here writes.
--
-- The policies call one SECURITY DEFINER helper, which reads the requests
-- and the assignments as their owner: the policies of the two tables never
-- call each other, so there is no recursion.

-- ─── 1. The caller's requests ──────────────────────────────────────────────
-- The ids of the requests the session's user initiated or was assigned to,
-- in the session's tenant; p_include_cc = false leaves out the requests on
-- which they are only CC. It takes no user or tenant argument: both come
-- from the claims.
CREATE FUNCTION public.workflow_my_request_ids(p_include_cc boolean)
RETURNS SETOF uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT r.id FROM public.workflow_requests r
  WHERE r.tenant_id = public.requesting_tenant_id()
    AND r.initiator_user_id = public.current_app_user_id()
  UNION
  SELECT a.request_id FROM public.workflow_request_assignees a
  WHERE a.tenant_id = public.requesting_tenant_id()
    AND a.user_id = public.current_app_user_id()
    AND (p_include_cc OR a.kind <> 'cc');
$$;
REVOKE ALL ON FUNCTION public.workflow_my_request_ids(boolean) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.workflow_my_request_ids(boolean) TO authenticated, prisma_app;

-- ─── 2. Requests and their log ─────────────────────────────────────────────
ALTER POLICY workflow_requests_select ON public.workflow_requests
  USING (tenant_id = (SELECT public.requesting_tenant_id())
    AND id IN (SELECT public.workflow_my_request_ids(true)));

ALTER POLICY workflow_actions_select ON public.workflow_actions
  USING (tenant_id = (SELECT public.requesting_tenant_id())
    AND request_id IN (SELECT public.workflow_my_request_ids(false)));

-- ─── 3. Assignments ────────────────────────────────────────────────────────
-- Opened for reading only: the engine stays their only writer.
DROP POLICY workflow_request_assignees_no_direct_access ON public.workflow_request_assignees;
CREATE POLICY workflow_request_assignees_select ON public.workflow_request_assignees
  FOR SELECT TO authenticated
  USING (tenant_id = (SELECT public.requesting_tenant_id())
    AND (request_id IN (SELECT public.workflow_my_request_ids(false))
      OR user_id = (SELECT public.current_app_user_id())));
GRANT SELECT ON public.workflow_request_assignees TO authenticated, prisma_app;

-- ─── 4. The definition a readable request runs on ──────────────────────────
-- Its name and code, for the inbox, besides admin.manage_config (edit),
-- which reads every definition. One policy, so the planner does not run two
-- permissive ones (D25). The configuration (steps, participants) stays with
-- admin.manage_config.
ALTER POLICY workflow_definitions_select ON public.workflow_definitions
  USING (tenant_id = (SELECT public.requesting_tenant_id())
    AND ((SELECT public.rbp_has_permission('admin.manage_config', 'edit'))
      OR id IN (
        SELECT r.definition_id FROM public.workflow_requests r
        WHERE r.tenant_id = (SELECT public.requesting_tenant_id())
          AND r.id IN (SELECT public.workflow_my_request_ids(true)))));

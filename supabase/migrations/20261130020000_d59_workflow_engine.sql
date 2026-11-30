-- D59 — Workflow engine and outbox relay (Phase 10, PR 2)
--
-- The engine runs in the database, in SECURITY DEFINER functions that only
-- prisma_app may execute: the web server calls them through Prisma with the
-- session's claims set in the same transaction (lib/workflows), so they read
-- the tenant with requesting_tenant_id() and the actor with
-- current_app_user_id(). No Data API RPC reaches them, so every call passes
-- the server's rate limiter and zod.
--
--   1. updated_at is set by the database (set_updated_at trigger); the app no
--      longer holds UPDATE on that column.
--   2. workflow_request_assignees: who each step was assigned to (approvers,
--      contributors and CC), resolved when the request reaches the step.
--      Closed to every role of the app; the inbox (PR 3) decides what
--      assignees may read.
--   3. workflow_actions.assignee_id: the assignment an action was taken
--      under (NULL for the initiator's actions).
--   4. One open request per subject and object type.
--   5. The outbox: a closed list of event types, the relay's claim
--      (relayed_at) and its index; the notification.deliver queue.
--   6. Engine functions: start, approve, reject, send back, comment,
--      delegate, resubmit and cancel. Each writes its log row and its outbox
--      rows in the same transaction.
--   7. Worker functions (worker_app only): claim, delivery context and mark.
--   8. anonymize_user (D10) suppresses the comments the person wrote, the
--      comments on requests about the person and any comment that names
--      them, and releases the person's live assignments.
--
-- D22: additive, except that UPDATE (updated_at) is revoked on the three
-- configuration tables; no running code writes them (they have no screen).

-- ─── 1. updated_at from the database ───────────────────────────────────────
CREATE FUNCTION public.set_updated_at()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.set_updated_at() FROM PUBLIC, anon, authenticated, service_role;

CREATE TRIGGER workflow_definitions_set_updated_at BEFORE UPDATE ON public.workflow_definitions
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
CREATE TRIGGER workflow_steps_set_updated_at BEFORE UPDATE ON public.workflow_steps
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
CREATE TRIGGER workflow_step_participants_set_updated_at BEFORE UPDATE ON public.workflow_step_participants
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
CREATE TRIGGER workflow_requests_set_updated_at BEFORE UPDATE ON public.workflow_requests
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

REVOKE UPDATE (updated_at) ON public.workflow_definitions, public.workflow_steps, public.workflow_step_participants
  FROM authenticated, prisma_app;

-- ─── 2. Assignees ───────────────────────────────────────────────────────────
-- Label in src/lib/i18n/es-MX.ts (D42).
CREATE TYPE public.workflow_assignment_kind AS ENUM ('approver', 'contributor', 'cc');

-- A snapshot taken when the request reaches a step: "it is your step" is a
-- lookup, a delegation hands over one approver's share, and a later change of
-- manager or group does not change who must act. released_at closes a row
-- when the step ends or its approver delegates.
CREATE TABLE public.workflow_request_assignees (
  id                     uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id              uuid        NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  request_id             uuid        NOT NULL,
  step_position          integer     NOT NULL CHECK (step_position >= 1),
  kind                   public.workflow_assignment_kind NOT NULL,
  assignee_type          public.workflow_assignee_type NOT NULL,
  user_id                uuid        NOT NULL,
  delegated_from_user_id uuid,
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now(),
  released_at            timestamptz,
  CONSTRAINT workflow_request_assignees_tenant_id_id_key UNIQUE (tenant_id, id),
  CONSTRAINT workflow_request_assignees_request_id_id_key UNIQUE (tenant_id, request_id, id),
  CONSTRAINT workflow_request_assignees_request_fkey FOREIGN KEY (tenant_id, request_id)
    REFERENCES public.workflow_requests (tenant_id, id),
  CONSTRAINT workflow_request_assignees_user_fkey FOREIGN KEY (tenant_id, user_id)
    REFERENCES public.users (tenant_id, id),
  CONSTRAINT workflow_request_assignees_delegated_from_fkey FOREIGN KEY (tenant_id, delegated_from_user_id)
    REFERENCES public.users (tenant_id, id),
  CONSTRAINT workflow_request_assignees_delegation CHECK (
    delegated_from_user_id IS NULL OR (kind = 'approver' AND delegated_from_user_id <> user_id)
  ),
  CONSTRAINT workflow_request_assignees_released CHECK (released_at IS NULL OR released_at >= created_at)
);

CREATE UNIQUE INDEX workflow_request_assignees_live_key
  ON public.workflow_request_assignees (tenant_id, request_id, step_position, kind, user_id)
  WHERE released_at IS NULL;
CREATE INDEX idx_workflow_request_assignees_request
  ON public.workflow_request_assignees (tenant_id, request_id, step_position);
CREATE INDEX idx_workflow_request_assignees_user ON public.workflow_request_assignees (tenant_id, user_id);
CREATE INDEX idx_workflow_request_assignees_delegated_from
  ON public.workflow_request_assignees (tenant_id, delegated_from_user_id);

CREATE TRIGGER workflow_request_assignees_set_updated_at BEFORE UPDATE ON public.workflow_request_assignees
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

ALTER TABLE public.workflow_request_assignees ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.workflow_request_assignees FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.workflow_request_assignees FROM anon, authenticated, prisma_app;
CREATE POLICY workflow_request_assignees_no_direct_access ON public.workflow_request_assignees
  AS RESTRICTIVE FOR ALL TO anon, authenticated
  USING (false) WITH CHECK (false);

-- ─── 3. The capacity of each action ────────────────────────────────────────
-- The assignment must belong to the same request. An approver's actions
-- always carry it; the initiator's submit and cancel never do; a comment
-- carries it unless the initiator wrote it.
ALTER TABLE public.workflow_actions ADD COLUMN assignee_id uuid;
ALTER TABLE public.workflow_actions ADD CONSTRAINT workflow_actions_assignee_fkey
  FOREIGN KEY (tenant_id, request_id, assignee_id)
  REFERENCES public.workflow_request_assignees (tenant_id, request_id, id);
ALTER TABLE public.workflow_actions ADD CONSTRAINT workflow_actions_assignee_capacity CHECK (
  CASE
    WHEN action IN ('approve', 'reject', 'send_back', 'delegate') THEN assignee_id IS NOT NULL
    WHEN action IN ('submit', 'cancel') THEN assignee_id IS NULL
    ELSE true
  END
);
CREATE INDEX idx_workflow_actions_assignee ON public.workflow_actions (tenant_id, request_id, assignee_id);

-- ─── 4. One open request per subject and object type ───────────────────────
-- Two pending changes of one kind for one person would overwrite each other.
CREATE UNIQUE INDEX workflow_requests_one_open_key
  ON public.workflow_requests (tenant_id, subject_user_id, object_type)
  WHERE status IN ('pending', 'sent_back');

-- ─── 5. Outbox: event types, claim and queue ───────────────────────────────
ALTER TABLE public.notification_outbox ADD CONSTRAINT notification_outbox_event_type_known CHECK (
  event_type IN (
    'workflow.assigned', 'workflow.contributor', 'workflow.cc', 'workflow.approved',
    'workflow.rejected', 'workflow.sent_back', 'workflow.cancelled', 'workflow.commented'
  )
);
-- When the relay last handed the row to pg-boss. A row is handed again only
-- after its lease (15 minutes) runs out, so a pass that failed half way is
-- retried soon. The lease does not prevent a second job: the job id is the
-- row id, and pg-boss ignores a send whose id it already has.
ALTER TABLE public.notification_outbox ADD COLUMN relayed_at timestamptz;
CREATE INDEX idx_notification_outbox_pending ON public.notification_outbox (created_at)
  WHERE status = 'pending';

-- Like email.send (D20): 5 retries with exponential backoff from 30 s, then
-- the dead letter queue; finished jobs are deleted after one day.
SELECT pgboss.create_queue(
  'notification.deliver',
  '{"policy":"standard","retryLimit":5,"retryDelay":30,"retryBackoff":true,"deadLetter":"system.dead_letter","deleteAfterSeconds":86400}'::jsonb
);

-- ─── 6. Engine ──────────────────────────────────────────────────────────────
-- Errors: SQLSTATE P0001 with a stable code as the message; the web layer
-- maps the code to a Spanish message (lib/workflows/errors.ts) and shows it
-- with the request id. Every read filters tenant_id explicitly: the owner of
-- these functions is not under RLS.

-- Internal helpers: no role of the app executes them.

-- The tenant and the actor of the call, from the session's claims.
CREATE FUNCTION public.workflow_session()
RETURNS TABLE (tenant_id uuid, actor_id uuid)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid;
  v_actor  uuid;
BEGIN
  -- A pooled connection keeps an empty setting after a transaction that set
  -- claims; requesting_tenant_id() would raise on that empty value, so it is
  -- no session.
  IF nullif(current_setting('request.jwt.claims', true), '') IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'workflow.no_session';
  END IF;
  v_tenant := public.requesting_tenant_id();
  v_actor := public.current_app_user_id();
  IF v_tenant IS NULL OR v_actor IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'workflow.no_session';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.tenants t WHERE t.id = v_tenant AND t.suspended_at IS NULL)
     OR NOT EXISTS (
       SELECT 1 FROM public.users u
       WHERE u.tenant_id = v_tenant AND u.id = v_actor
         AND u.status = 'ACTIVE' AND u.deleted_at IS NULL AND NOT u.is_anonymized)
  THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'workflow.no_session';
  END IF;
  RETURN QUERY SELECT v_tenant, v_actor;
END;
$$;

-- People who can be given a step: active, not deleted or anonymized, with an account.
CREATE FUNCTION public.workflow_user_can_act(p_tenant_id uuid, p_user_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.users u
    WHERE u.tenant_id = p_tenant_id AND u.id = p_user_id
      AND u.status = 'ACTIVE' AND u.deleted_at IS NULL AND NOT u.is_anonymized
      AND u.auth_uid IS NOT NULL
  );
$$;

-- The manager on a person's current job record, the same source as D47's
-- direct_reports (end_date IS NULL).
CREATE FUNCTION public.workflow_current_manager(p_tenant_id uuid, p_user_id uuid)
RETURNS uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT j.manager_id FROM public.ec_job_information j
  WHERE j.tenant_id = p_tenant_id AND j.user_id = p_user_id AND j.end_date IS NULL
  ORDER BY j.start_date DESC
  LIMIT 1;
$$;

-- Everyone an assignee definition names for the subject: the two managers,
-- the holders of an RBP role whose grant covers the subject, the members of
-- a group, or one person. Only people who can act; never the subject.
CREATE FUNCTION public.workflow_resolve_assignees(
  p_tenant_id uuid, p_type public.workflow_assignee_type,
  p_role_id uuid, p_group_id uuid, p_user_id uuid, p_subject_id uuid
)
RETURNS SETOF uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT DISTINCT c.id
  FROM (
    SELECT public.workflow_current_manager(p_tenant_id, p_subject_id) AS id
    WHERE p_type = 'direct_manager'
    UNION ALL
    SELECT public.workflow_current_manager(p_tenant_id, public.workflow_current_manager(p_tenant_id, p_subject_id))
    WHERE p_type = 'second_manager'
    UNION ALL
    SELECT gm.user_id
    FROM public.role_grants rg
    JOIN public.group_members gm ON gm.tenant_id = rg.tenant_id AND gm.group_id = rg.granted_group_id
    WHERE p_type = 'rbp_role' AND rg.tenant_id = p_tenant_id AND rg.role_id = p_role_id
      AND public.rbp_target_in_population(p_tenant_id, gm.user_id, p_subject_id, rg.target_population::text)
    UNION ALL
    SELECT gm.user_id FROM public.group_members gm
    WHERE p_type = 'dynamic_group' AND gm.tenant_id = p_tenant_id AND gm.group_id = p_group_id
    UNION ALL
    SELECT p_user_id WHERE p_type = 'person'
  ) c
  WHERE c.id IS NOT NULL AND c.id <> p_subject_id
    AND public.workflow_user_can_act(p_tenant_id, c.id);
$$;

CREATE FUNCTION public.workflow_notify(
  p_tenant_id uuid, p_request_id uuid, p_recipient_id uuid, p_event text
)
RETURNS void
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
  INSERT INTO public.notification_outbox (tenant_id, recipient_user_id, channel, event_type, workflow_request_id)
  VALUES (p_tenant_id, p_recipient_id, 'email', p_event, p_request_id);
$$;

-- Closes every live assignment of a request (the step ended).
CREATE FUNCTION public.workflow_release(p_tenant_id uuid, p_request_id uuid)
RETURNS void
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
  UPDATE public.workflow_request_assignees a SET released_at = now()
  WHERE a.tenant_id = p_tenant_id AND a.request_id = p_request_id AND a.released_at IS NULL;
$$;

-- Takes the request to a step: resolves and stores its approvers,
-- contributors and CC, and notifies the approvers (workflow.assigned) and the
-- contributors (workflow.contributor); CC are notified when the step is
-- approved. The approvers never include the subject or the initiator; with
-- none left the call fails and its whole transaction rolls back, so no
-- request waits on nobody (an approval that would reach such a step fails
-- the same way, and the request stays where it was).
CREATE FUNCTION public.workflow_enter_step(p_tenant_id uuid, p_request_id uuid, p_position integer)
RETURNS void
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_request   public.workflow_requests;
  v_step      public.workflow_steps;
  v_approvers integer;
  v_part      record;
BEGIN
  SELECT * INTO v_request FROM public.workflow_requests r
  WHERE r.tenant_id = p_tenant_id AND r.id = p_request_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'workflow.not_found';
  END IF;
  SELECT * INTO v_step FROM public.workflow_steps s
  WHERE s.tenant_id = p_tenant_id AND s.definition_id = v_request.definition_id
    AND s.position = p_position AND s.deleted_at IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'workflow.no_steps';
  END IF;

  INSERT INTO public.workflow_request_assignees (tenant_id, request_id, step_position, kind, assignee_type, user_id)
  SELECT p_tenant_id, p_request_id, p_position, 'approver', v_step.assignee_type, a.id
  FROM public.workflow_resolve_assignees(
    p_tenant_id, v_step.assignee_type, v_step.role_id, v_step.group_id, v_step.user_id, v_request.subject_user_id) AS a(id)
  WHERE a.id <> v_request.initiator_user_id;
  GET DIAGNOSTICS v_approvers = ROW_COUNT;
  IF v_approvers = 0 THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'workflow.no_assignee';
  END IF;

  FOR v_part IN
    SELECT p.participant_role, p.assignee_type, p.role_id, p.group_id, p.user_id
    FROM public.workflow_step_participants p
    WHERE p.tenant_id = p_tenant_id AND p.step_id = v_step.id AND p.deleted_at IS NULL
  LOOP
    INSERT INTO public.workflow_request_assignees (tenant_id, request_id, step_position, kind, assignee_type, user_id)
    SELECT p_tenant_id, p_request_id, p_position, v_part.participant_role::text::public.workflow_assignment_kind,
           v_part.assignee_type, a.id
    FROM public.workflow_resolve_assignees(
      p_tenant_id, v_part.assignee_type, v_part.role_id, v_part.group_id, v_part.user_id, v_request.subject_user_id) AS a(id)
    ON CONFLICT DO NOTHING;
  END LOOP;

  UPDATE public.workflow_requests r SET current_step_position = p_position, status = 'pending'
  WHERE r.tenant_id = p_tenant_id AND r.id = p_request_id;

  PERFORM public.workflow_notify(p_tenant_id, p_request_id, a.user_id,
    CASE a.kind WHEN 'approver' THEN 'workflow.assigned' ELSE 'workflow.contributor' END)
  FROM public.workflow_request_assignees a
  WHERE a.tenant_id = p_tenant_id AND a.request_id = p_request_id AND a.step_position = p_position
    AND a.released_at IS NULL AND a.kind IN ('approver', 'contributor');
END;
$$;

-- The first live step after position p_after, or NULL.
CREATE FUNCTION public.workflow_next_position(p_tenant_id uuid, p_definition_id uuid, p_after integer)
RETURNS integer
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT min(s.position) FROM public.workflow_steps s
  WHERE s.tenant_id = p_tenant_id AND s.definition_id = p_definition_id
    AND s.deleted_at IS NULL AND s.position > p_after;
$$;

-- The caller's live assignment of the given kinds on the request's current
-- step, approver first, or NULL.
CREATE FUNCTION public.workflow_my_assignment(
  p_tenant_id uuid, p_request public.workflow_requests, p_actor_id uuid, p_kinds public.workflow_assignment_kind[]
)
RETURNS uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT a.id FROM public.workflow_request_assignees a
  WHERE a.tenant_id = p_tenant_id AND a.request_id = p_request.id
    AND a.step_position = p_request.current_step_position
    AND a.user_id = p_actor_id AND a.released_at IS NULL AND a.kind = ANY (p_kinds)
  ORDER BY (a.kind <> 'approver'), a.kind
  LIMIT 1;
$$;

-- Locks and returns a request of the session's tenant.
CREATE FUNCTION public.workflow_lock_request(p_tenant_id uuid, p_request_id uuid)
RETURNS public.workflow_requests
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_request public.workflow_requests;
BEGIN
  SELECT * INTO v_request FROM public.workflow_requests r
  WHERE r.tenant_id = p_tenant_id AND r.id = p_request_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'workflow.not_found';
  END IF;
  RETURN v_request;
END;
$$;

CREATE FUNCTION public.workflow_log(
  p_tenant_id uuid, p_request public.workflow_requests, p_action public.workflow_action_type,
  p_actor_id uuid, p_assignee_id uuid, p_comment text, p_delegate_to uuid DEFAULT NULL
)
RETURNS void
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
  INSERT INTO public.workflow_actions
    (tenant_id, request_id, step_position, action, actor_user_id, assignee_id, delegate_to_user_id, comment)
  VALUES (p_tenant_id, p_request.id, p_request.current_step_position, p_action, p_actor_id, p_assignee_id,
          p_delegate_to, nullif(btrim(p_comment), ''));
$$;

-- Notifies the live approvers of the request's current step.
CREATE FUNCTION public.workflow_notify_approvers(p_tenant_id uuid, p_request public.workflow_requests, p_event text, p_except uuid)
RETURNS void
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  PERFORM public.workflow_notify(p_tenant_id, p_request.id, a.user_id, p_event)
  FROM public.workflow_request_assignees a
  WHERE a.tenant_id = p_tenant_id AND a.request_id = p_request.id
    AND a.step_position = p_request.current_step_position AND a.released_at IS NULL
    AND a.kind = 'approver' AND a.user_id IS DISTINCT FROM p_except;
END;
$$;

REVOKE ALL ON FUNCTION public.workflow_session() FROM PUBLIC, anon, authenticated, service_role, prisma_app;
REVOKE ALL ON FUNCTION public.workflow_user_can_act(uuid, uuid) FROM PUBLIC, anon, authenticated, service_role, prisma_app;
REVOKE ALL ON FUNCTION public.workflow_current_manager(uuid, uuid) FROM PUBLIC, anon, authenticated, service_role, prisma_app;
REVOKE ALL ON FUNCTION public.workflow_resolve_assignees(uuid, public.workflow_assignee_type, uuid, uuid, uuid, uuid)
  FROM PUBLIC, anon, authenticated, service_role, prisma_app;
REVOKE ALL ON FUNCTION public.workflow_notify(uuid, uuid, uuid, text) FROM PUBLIC, anon, authenticated, service_role, prisma_app;
REVOKE ALL ON FUNCTION public.workflow_release(uuid, uuid) FROM PUBLIC, anon, authenticated, service_role, prisma_app;
REVOKE ALL ON FUNCTION public.workflow_enter_step(uuid, uuid, integer) FROM PUBLIC, anon, authenticated, service_role, prisma_app;
REVOKE ALL ON FUNCTION public.workflow_next_position(uuid, uuid, integer) FROM PUBLIC, anon, authenticated, service_role, prisma_app;
REVOKE ALL ON FUNCTION public.workflow_my_assignment(uuid, public.workflow_requests, uuid, public.workflow_assignment_kind[])
  FROM PUBLIC, anon, authenticated, service_role, prisma_app;
REVOKE ALL ON FUNCTION public.workflow_lock_request(uuid, uuid) FROM PUBLIC, anon, authenticated, service_role, prisma_app;
REVOKE ALL ON FUNCTION public.workflow_log(uuid, public.workflow_requests, public.workflow_action_type, uuid, uuid, text, uuid)
  FROM PUBLIC, anon, authenticated, service_role, prisma_app;
REVOKE ALL ON FUNCTION public.workflow_notify_approvers(uuid, public.workflow_requests, text, uuid)
  FROM PUBLIC, anon, authenticated, service_role, prisma_app;

-- The engine's entry points (prisma_app only).

-- Starts a request on the published version of a workflow, for one change
-- (p_object_id) about one person, and takes it to its first step. The
-- calling flow authorizes the actor over the subject and the object (can(),
-- D47) and checks that the object exists; the engine does not know it.
CREATE FUNCTION public.workflow_start(p_code text, p_object_id uuid, p_subject_user_id uuid, p_comment text DEFAULT NULL)
RETURNS uuid
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_session    record;
  v_definition public.workflow_definitions;
  v_first      integer;
  v_request    public.workflow_requests;
  v_constraint text;
BEGIN
  SELECT * INTO v_session FROM public.workflow_session();
  SELECT * INTO v_definition FROM public.workflow_definitions d
  WHERE d.tenant_id = v_session.tenant_id AND d.code = p_code AND d.status = 'published' AND d.deleted_at IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'workflow.no_published_version';
  END IF;
  -- A deleted or anonymized person is never the subject of a new request.
  IF NOT EXISTS (
    SELECT 1 FROM public.users u
    WHERE u.tenant_id = v_session.tenant_id AND u.id = p_subject_user_id
      AND u.deleted_at IS NULL AND NOT u.is_anonymized)
  THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'workflow.invalid_subject';
  END IF;
  v_first := public.workflow_next_position(v_session.tenant_id, v_definition.id, 0);
  IF v_first IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'workflow.no_steps';
  END IF;

  BEGIN
    INSERT INTO public.workflow_requests
      (tenant_id, definition_id, object_type, object_id, initiator_user_id, subject_user_id, current_step_position)
    VALUES (v_session.tenant_id, v_definition.id, v_definition.object_type, p_object_id, v_session.actor_id,
            p_subject_user_id, v_first)
    RETURNING * INTO v_request;
  EXCEPTION WHEN unique_violation THEN
    GET STACKED DIAGNOSTICS v_constraint = CONSTRAINT_NAME;
    IF v_constraint = 'workflow_requests_one_per_object_key' THEN
      RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'workflow.already_started';
    ELSIF v_constraint = 'workflow_requests_one_open_key' THEN
      RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'workflow.already_open';
    END IF;
    RAISE;
  END;

  PERFORM public.workflow_log(v_session.tenant_id, v_request, 'submit', v_session.actor_id, NULL, p_comment);
  PERFORM public.workflow_enter_step(v_session.tenant_id, v_request.id, v_first);
  RETURN v_request.id;
END;
$$;

-- Approves the current step ("any one approver"): its CC are notified, and
-- the request goes to the next live step or, after the last one, is approved.
CREATE FUNCTION public.workflow_approve(p_request_id uuid, p_comment text DEFAULT NULL)
RETURNS public.workflow_request_status
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_session  record;
  v_request  public.workflow_requests;
  v_assign   uuid;
  v_next     integer;
BEGIN
  SELECT * INTO v_session FROM public.workflow_session();
  v_request := public.workflow_lock_request(v_session.tenant_id, p_request_id);
  IF v_request.status <> 'pending' THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'workflow.invalid_state';
  END IF;
  v_assign := public.workflow_my_assignment(v_session.tenant_id, v_request, v_session.actor_id, ARRAY['approver']::public.workflow_assignment_kind[]);
  IF v_assign IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'workflow.not_your_step';
  END IF;

  PERFORM public.workflow_log(v_session.tenant_id, v_request, 'approve', v_session.actor_id, v_assign, p_comment);
  PERFORM public.workflow_notify(v_session.tenant_id, v_request.id, a.user_id, 'workflow.cc')
  FROM public.workflow_request_assignees a
  WHERE a.tenant_id = v_session.tenant_id AND a.request_id = v_request.id
    AND a.step_position = v_request.current_step_position AND a.released_at IS NULL AND a.kind = 'cc';
  PERFORM public.workflow_release(v_session.tenant_id, v_request.id);

  v_next := public.workflow_next_position(v_session.tenant_id, v_request.definition_id, v_request.current_step_position);
  IF v_next IS NOT NULL THEN
    PERFORM public.workflow_enter_step(v_session.tenant_id, v_request.id, v_next);
    RETURN 'pending';
  END IF;
  UPDATE public.workflow_requests r SET status = 'approved', completed_at = now()
  WHERE r.tenant_id = v_session.tenant_id AND r.id = v_request.id;
  PERFORM public.workflow_notify(v_session.tenant_id, v_request.id, v_request.initiator_user_id, 'workflow.approved');
  RETURN 'approved';
END;
$$;

-- Rejects the request: it closes, and the initiator is notified.
CREATE FUNCTION public.workflow_reject(p_request_id uuid, p_comment text DEFAULT NULL)
RETURNS public.workflow_request_status
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_session record;
  v_request public.workflow_requests;
  v_assign  uuid;
BEGIN
  SELECT * INTO v_session FROM public.workflow_session();
  v_request := public.workflow_lock_request(v_session.tenant_id, p_request_id);
  IF v_request.status <> 'pending' THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'workflow.invalid_state';
  END IF;
  v_assign := public.workflow_my_assignment(v_session.tenant_id, v_request, v_session.actor_id, ARRAY['approver']::public.workflow_assignment_kind[]);
  IF v_assign IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'workflow.not_your_step';
  END IF;
  PERFORM public.workflow_log(v_session.tenant_id, v_request, 'reject', v_session.actor_id, v_assign, p_comment);
  PERFORM public.workflow_release(v_session.tenant_id, v_request.id);
  UPDATE public.workflow_requests r SET status = 'rejected', completed_at = now()
  WHERE r.tenant_id = v_session.tenant_id AND r.id = v_request.id;
  PERFORM public.workflow_notify(v_session.tenant_id, v_request.id, v_request.initiator_user_id, 'workflow.rejected');
  RETURN 'rejected';
END;
$$;

-- Sends the request back to its initiator, who may resubmit or cancel it.
CREATE FUNCTION public.workflow_send_back(p_request_id uuid, p_comment text DEFAULT NULL)
RETURNS public.workflow_request_status
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_session record;
  v_request public.workflow_requests;
  v_assign  uuid;
BEGIN
  SELECT * INTO v_session FROM public.workflow_session();
  v_request := public.workflow_lock_request(v_session.tenant_id, p_request_id);
  IF v_request.status <> 'pending' THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'workflow.invalid_state';
  END IF;
  v_assign := public.workflow_my_assignment(v_session.tenant_id, v_request, v_session.actor_id, ARRAY['approver']::public.workflow_assignment_kind[]);
  IF v_assign IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'workflow.not_your_step';
  END IF;
  PERFORM public.workflow_log(v_session.tenant_id, v_request, 'send_back', v_session.actor_id, v_assign, p_comment);
  PERFORM public.workflow_release(v_session.tenant_id, v_request.id);
  UPDATE public.workflow_requests r SET status = 'sent_back'
  WHERE r.tenant_id = v_session.tenant_id AND r.id = v_request.id;
  PERFORM public.workflow_notify(v_session.tenant_id, v_request.id, v_request.initiator_user_id, 'workflow.sent_back');
  RETURN 'sent_back';
END;
$$;

-- A comment from the initiator or from an approver or contributor of the
-- current step, while the request is open (on a request sent back, only the
-- initiator: its assignments were released); the initiator is notified when
-- someone else writes.
CREATE FUNCTION public.workflow_comment(p_request_id uuid, p_comment text)
RETURNS public.workflow_request_status
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_session record;
  v_request public.workflow_requests;
  v_assign  uuid;
BEGIN
  SELECT * INTO v_session FROM public.workflow_session();
  v_request := public.workflow_lock_request(v_session.tenant_id, p_request_id);
  IF v_request.status NOT IN ('pending', 'sent_back') THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'workflow.invalid_state';
  END IF;
  IF nullif(btrim(p_comment), '') IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'workflow.comment_required';
  END IF;
  v_assign := public.workflow_my_assignment(v_session.tenant_id, v_request, v_session.actor_id,
    ARRAY['approver', 'contributor']::public.workflow_assignment_kind[]);
  IF v_assign IS NULL AND v_session.actor_id <> v_request.initiator_user_id THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'workflow.not_your_step';
  END IF;
  PERFORM public.workflow_log(v_session.tenant_id, v_request, 'comment', v_session.actor_id, v_assign, p_comment);
  IF v_session.actor_id <> v_request.initiator_user_id THEN
    PERFORM public.workflow_notify(v_session.tenant_id, v_request.id, v_request.initiator_user_id, 'workflow.commented');
  END IF;
  RETURN v_request.status;
END;
$$;

-- Hands the caller's share of the current step to another person: active,
-- of the tenant, not the subject, not the initiator, not already an
-- approver of the step.
CREATE FUNCTION public.workflow_delegate(p_request_id uuid, p_to_user_id uuid, p_comment text DEFAULT NULL)
RETURNS public.workflow_request_status
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_session record;
  v_request public.workflow_requests;
  v_assign  uuid;
BEGIN
  SELECT * INTO v_session FROM public.workflow_session();
  v_request := public.workflow_lock_request(v_session.tenant_id, p_request_id);
  IF v_request.status <> 'pending' THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'workflow.invalid_state';
  END IF;
  v_assign := public.workflow_my_assignment(v_session.tenant_id, v_request, v_session.actor_id, ARRAY['approver']::public.workflow_assignment_kind[]);
  IF v_assign IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'workflow.not_your_step';
  END IF;
  IF p_to_user_id IS NULL
     OR p_to_user_id IN (v_session.actor_id, v_request.subject_user_id, v_request.initiator_user_id)
     OR NOT public.workflow_user_can_act(v_session.tenant_id, p_to_user_id)
     OR EXISTS (
       SELECT 1 FROM public.workflow_request_assignees a
       WHERE a.tenant_id = v_session.tenant_id AND a.request_id = v_request.id
         AND a.step_position = v_request.current_step_position AND a.released_at IS NULL
         AND a.kind = 'approver' AND a.user_id = p_to_user_id)
  THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'workflow.invalid_delegate';
  END IF;

  PERFORM public.workflow_log(v_session.tenant_id, v_request, 'delegate', v_session.actor_id, v_assign, p_comment, p_to_user_id);
  UPDATE public.workflow_request_assignees a SET released_at = now()
  WHERE a.tenant_id = v_session.tenant_id AND a.id = v_assign;
  INSERT INTO public.workflow_request_assignees
    (tenant_id, request_id, step_position, kind, assignee_type, user_id, delegated_from_user_id)
  SELECT v_session.tenant_id, v_request.id, v_request.current_step_position, 'approver', 'person',
         p_to_user_id, v_session.actor_id;
  PERFORM public.workflow_notify(v_session.tenant_id, v_request.id, p_to_user_id, 'workflow.assigned');
  RETURN 'pending';
END;
$$;

-- The initiator resends a request that was sent back; it starts again at
-- the first live step, with its assignees resolved again.
CREATE FUNCTION public.workflow_resubmit(p_request_id uuid, p_comment text DEFAULT NULL)
RETURNS public.workflow_request_status
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_session record;
  v_request public.workflow_requests;
  v_first   integer;
BEGIN
  SELECT * INTO v_session FROM public.workflow_session();
  v_request := public.workflow_lock_request(v_session.tenant_id, p_request_id);
  IF v_request.initiator_user_id <> v_session.actor_id THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'workflow.not_initiator';
  END IF;
  IF v_request.status <> 'sent_back' THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'workflow.invalid_state';
  END IF;
  v_first := public.workflow_next_position(v_session.tenant_id, v_request.definition_id, 0);
  IF v_first IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'workflow.no_steps';
  END IF;
  UPDATE public.workflow_requests r SET current_step_position = v_first
  WHERE r.tenant_id = v_session.tenant_id AND r.id = v_request.id
  RETURNING * INTO v_request;
  PERFORM public.workflow_log(v_session.tenant_id, v_request, 'submit', v_session.actor_id, NULL, p_comment);
  PERFORM public.workflow_enter_step(v_session.tenant_id, v_request.id, v_first);
  RETURN 'pending';
END;
$$;

-- The initiator withdraws an open request; its approvers are notified.
CREATE FUNCTION public.workflow_cancel(p_request_id uuid, p_comment text DEFAULT NULL)
RETURNS public.workflow_request_status
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_session record;
  v_request public.workflow_requests;
BEGIN
  SELECT * INTO v_session FROM public.workflow_session();
  v_request := public.workflow_lock_request(v_session.tenant_id, p_request_id);
  IF v_request.initiator_user_id <> v_session.actor_id THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'workflow.not_initiator';
  END IF;
  IF v_request.status NOT IN ('pending', 'sent_back') THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'workflow.invalid_state';
  END IF;
  PERFORM public.workflow_log(v_session.tenant_id, v_request, 'cancel', v_session.actor_id, NULL, p_comment);
  PERFORM public.workflow_notify_approvers(v_session.tenant_id, v_request, 'workflow.cancelled', NULL);
  PERFORM public.workflow_release(v_session.tenant_id, v_request.id);
  UPDATE public.workflow_requests r SET status = 'cancelled', completed_at = now()
  WHERE r.tenant_id = v_session.tenant_id AND r.id = v_request.id;
  RETURN 'cancelled';
END;
$$;

REVOKE ALL ON FUNCTION public.workflow_start(text, uuid, uuid, text) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.workflow_approve(uuid, text) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.workflow_reject(uuid, text) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.workflow_send_back(uuid, text) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.workflow_comment(uuid, text) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.workflow_delegate(uuid, uuid, text) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.workflow_resubmit(uuid, text) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.workflow_cancel(uuid, text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.workflow_start(text, uuid, uuid, text) TO prisma_app;
GRANT EXECUTE ON FUNCTION public.workflow_approve(uuid, text) TO prisma_app;
GRANT EXECUTE ON FUNCTION public.workflow_reject(uuid, text) TO prisma_app;
GRANT EXECUTE ON FUNCTION public.workflow_send_back(uuid, text) TO prisma_app;
GRANT EXECUTE ON FUNCTION public.workflow_comment(uuid, text) TO prisma_app;
GRANT EXECUTE ON FUNCTION public.workflow_delegate(uuid, uuid, text) TO prisma_app;
GRANT EXECUTE ON FUNCTION public.workflow_resubmit(uuid, text) TO prisma_app;
GRANT EXECUTE ON FUNCTION public.workflow_cancel(uuid, text) TO prisma_app;

-- ─── 7. Worker functions (worker_app only) ─────────────────────────────────
-- Claims up to p_limit pending rows for the relay, oldest first. A row the
-- relay handed over in the last 15 minutes is skipped (its job is in the
-- queue or retrying; handing it again is harmless, see relayed_at). A pending
-- row older than a day is closed as failed with outbox.expired, so a lost job
-- is never sent days later; those rows come back with expired = true, for
-- the relay to count.
CREATE FUNCTION public.notification_outbox_claim(p_limit integer)
RETURNS TABLE (id uuid, expired boolean)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_limit integer := least(greatest(coalesce(p_limit, 1), 1), 500);
BEGIN
  RETURN QUERY
  WITH stale AS (
    SELECT o.id FROM public.notification_outbox o
    WHERE o.status = 'pending' AND o.created_at < now() - interval '1 day'
    ORDER BY o.created_at
    LIMIT v_limit
    FOR UPDATE SKIP LOCKED
  ), closed AS (
    UPDATE public.notification_outbox o
    SET status = 'failed', processed_at = now(), error_code = 'outbox.expired'
    FROM stale WHERE o.id = stale.id
    RETURNING o.id
  )
  SELECT closed.id, true FROM closed;

  RETURN QUERY
  WITH claimed AS (
    SELECT o.id FROM public.notification_outbox o
    WHERE o.status = 'pending' AND o.created_at >= now() - interval '1 day'
      AND (o.relayed_at IS NULL OR o.relayed_at < now() - interval '15 minutes')
    ORDER BY o.created_at
    LIMIT v_limit
    FOR UPDATE SKIP LOCKED
  ), relayed AS (
    UPDATE public.notification_outbox o SET relayed_at = now()
    FROM claimed WHERE o.id = claimed.id
    RETURNING o.id
  )
  SELECT relayed.id, false FROM relayed;
END;
$$;

-- What the worker needs to deliver one row, with an explicit outcome:
-- 'deliver', 'skip' (no longer pending: never send twice), or a permanent
-- failure ('tenant.suspended', 'recipient.inactive'). The recipient's
-- address is returned only for a pending email row to an active recipient
-- of an active tenant. Phase 12 will add D58's authorized list of TEST and
-- DEV here.
CREATE FUNCTION public.notification_delivery(p_outbox_id uuid)
RETURNS TABLE (
  outcome text, tenant_id uuid, tenant_slug text, channel public.notification_channel, event_type text,
  workflow_request_id uuid, recipient_user_id uuid, recipient_email text, time_zone text, created_at timestamptz
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT
    CASE
      WHEN o.status <> 'pending' THEN 'skip'
      WHEN t.suspended_at IS NOT NULL THEN 'tenant.suspended'
      WHEN u.id IS NULL OR u.status <> 'ACTIVE' OR u.deleted_at IS NOT NULL OR u.is_anonymized THEN 'recipient.inactive'
      ELSE 'deliver'
    END,
    o.tenant_id, t.slug, o.channel, o.event_type, o.workflow_request_id, o.recipient_user_id,
    CASE WHEN o.status = 'pending' AND o.channel = 'email' AND t.suspended_at IS NULL
          AND u.status = 'ACTIVE' AND u.deleted_at IS NULL AND NOT u.is_anonymized
         THEN u.email END,
    (SELECT c.value_json #>> '{}' FROM public.system_configurations c
     WHERE c.tenant_id = o.tenant_id AND c.key = 'platform.timezone'),
    o.created_at
  FROM public.notification_outbox o
  JOIN public.tenants t ON t.id = o.tenant_id
  LEFT JOIN public.users u ON u.tenant_id = o.tenant_id AND u.id = o.recipient_user_id
  WHERE o.id = p_outbox_id;
$$;

-- Closes a pending row as sent or failed (with a safe code exactly when
-- failed). Returns false if the row was not pending.
CREATE FUNCTION public.notification_outbox_mark(
  p_outbox_id uuid, p_status public.notification_outbox_status, p_error_code text
)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF p_status NOT IN ('sent', 'failed') THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'notification_outbox_mark: invalid status';
  END IF;
  UPDATE public.notification_outbox o
  SET status = p_status, processed_at = now(),
      error_code = CASE WHEN p_status = 'failed' THEN p_error_code END
  WHERE o.id = p_outbox_id AND o.status = 'pending';
  RETURN FOUND;
END;
$$;

REVOKE ALL ON FUNCTION public.notification_outbox_claim(integer) FROM PUBLIC, anon, authenticated, service_role, prisma_app;
REVOKE ALL ON FUNCTION public.notification_delivery(uuid) FROM PUBLIC, anon, authenticated, service_role, prisma_app;
REVOKE ALL ON FUNCTION public.notification_outbox_mark(uuid, public.notification_outbox_status, text)
  FROM PUBLIC, anon, authenticated, service_role, prisma_app;
GRANT EXECUTE ON FUNCTION public.notification_outbox_claim(integer) TO worker_app;
GRANT EXECUTE ON FUNCTION public.notification_delivery(uuid) TO worker_app;
GRANT EXECUTE ON FUNCTION public.notification_outbox_mark(uuid, public.notification_outbox_status, text) TO worker_app;

-- ─── 8. ARCO (D10) ──────────────────────────────────────────────────────────
-- anonymize_user as of D57, plus the suppression of workflow comments and the
-- release of the person's live assignments.
CREATE OR REPLACE FUNCTION public.anonymize_user(p_user_id uuid, p_arco_request_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_tenant_id uuid;
  v_actor_id  uuid;
  v_user      record;
  v_request   record;
  v_needles   text[];
  v_token     text;
  v_now       timestamptz := now();
BEGIN
  SELECT u.id, u.tenant_id INTO v_actor_id, v_tenant_id
  FROM public.users u
  WHERE u.auth_uid = auth.uid()
    AND u.tenant_id = public.requesting_tenant_id()
  LIMIT 1;

  IF v_actor_id IS NULL THEN
    RAISE EXCEPTION 'Caller not found';
  END IF;

  IF NOT public.is_tenant_admin() THEN
    RAISE EXCEPTION 'Only tenant admins can anonymize users';
  END IF;

  SELECT * INTO v_user
  FROM public.users
  WHERE id = p_user_id AND tenant_id = v_tenant_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'User not found in tenant: %', p_user_id;
  END IF;

  IF v_user.is_anonymized THEN
    RAISE EXCEPTION 'User already anonymized: %', p_user_id;
  END IF;

  SELECT * INTO v_request
  FROM public.arco_requests
  WHERE id = p_arco_request_id AND tenant_id = v_tenant_id;

  IF NOT FOUND
     OR v_request.request_type <> 'cancelacion'
     OR v_request.subject_id <> p_user_id THEN
    RAISE EXCEPTION 'A cancelacion ARCO request for this user is required';
  END IF;

  IF v_request.status NOT IN ('pending', 'in_progress') THEN
    RAISE EXCEPTION 'ARCO request already processed: %', p_arco_request_id;
  END IF;

  -- Original personal values, used only to scrub earlier audit entries.
  SELECT array_agg(DISTINCT v) INTO v_needles
  FROM (
    SELECT unnest(ARRAY[v_user.first_name, v_user.last_name, v_user.email]) AS v
    UNION ALL
    SELECT unnest(ARRAY[
      pi.first_name, pi.last_name, pi.middle_name, pi.phone, pi.personal_email,
      pi.national_id, pi.tax_id, pi.address_line1, pi.address_line2,
      pi.emergency_contact_name, pi.emergency_contact_phone, pi.date_of_birth::text
    ])
    FROM public.ec_personal_information pi
    WHERE pi.user_id = p_user_id AND pi.tenant_id = v_tenant_id
  ) s
  WHERE v IS NOT NULL AND length(v) >= 3;

  -- Random, not derived from the user: cannot be linked back.
  v_token := 'ANON-' || substr(md5(gen_random_uuid()::text), 1, 8);

  UPDATE public.users SET
    first_name    = v_token,
    last_name     = 'ANONIMIZADO',
    -- D57: emails are stored in lower case; the token keeps its case in the names.
    email         = lower(v_token) || '@removed.local',
    is_anonymized = true,
    deleted_at    = v_now,
    status        = 'TERMINATED',
    updated_at    = v_now
  WHERE id = p_user_id AND tenant_id = v_tenant_id;

  UPDATE public.ec_personal_information SET
    first_name              = v_token,
    last_name               = 'ANONIMIZADO',
    middle_name             = NULL,
    date_of_birth           = NULL,
    gender                  = NULL,
    marital_status          = NULL,
    nationality             = NULL,
    national_id             = NULL,
    tax_id                  = NULL,
    phone                   = NULL,
    personal_email          = NULL,
    address_line1           = NULL,
    address_line2           = NULL,
    city                    = NULL,
    state                   = NULL,
    postal_code             = NULL,
    country                 = NULL,
    emergency_contact_name  = NULL,
    emergency_contact_phone = NULL,
    event_reason            = NULL,
    updated_at              = v_now
  WHERE user_id = p_user_id AND tenant_id = v_tenant_id;

  IF v_needles IS NOT NULL THEN
    UPDATE public.audit_logs al SET
      diff         = public.scrub_personal_data(al.diff, v_needles),
      details_json = public.scrub_personal_data(al.details_json, v_needles)
    WHERE al.tenant_id = v_tenant_id
      AND EXISTS (
        SELECT 1 FROM unnest(v_needles) n
        WHERE position(lower(n) IN lower(coalesce(al.diff::text, '') || coalesce(al.details_json::text, ''))) > 0
      );
  END IF;

  -- D59: the workflow log is immutable for the app, but the person's comments,
  -- the comments on requests about the person and any comment that names
  -- them are suppressed (this function's owner is outside RLS). A comment
  -- names them when a value appears as a whole word, so anonymizing "Eva"
  -- does not wipe every comment that says "nueva".
  UPDATE public.workflow_actions wa SET comment = '[suprimido]'
  WHERE wa.tenant_id = v_tenant_id AND wa.comment IS NOT NULL AND wa.comment <> '[suprimido]'
    AND (
      wa.actor_user_id = p_user_id
      OR wa.request_id IN (
        SELECT r.id FROM public.workflow_requests r
        WHERE r.tenant_id = v_tenant_id AND r.subject_user_id = p_user_id)
      OR (v_needles IS NOT NULL AND EXISTS (
        SELECT 1 FROM unnest(v_needles) n
        WHERE wa.comment ~* ('(^|[^[:alnum:]_])'
                             || regexp_replace(n, '([^[:alnum:][:space:]])', '\\\1', 'g')
                             || '($|[^[:alnum:]_])')))
    );

  -- D59: the person no longer acts on any step. A request left with no live
  -- approver waits for its initiator to cancel it, or for the reassignment
  -- the inbox brings (PR 3).
  UPDATE public.workflow_request_assignees a SET released_at = v_now
  WHERE a.tenant_id = v_tenant_id AND a.user_id = p_user_id AND a.released_at IS NULL;

  PERFORM public.write_audit_log(
    v_tenant_id,
    v_actor_id,
    'arco.anonymize',
    'users',
    p_user_id::text,
    jsonb_build_object('arco_request_id', p_arco_request_id)
  );

  RETURN jsonb_build_object(
    'user_id', p_user_id,
    'arco_request_id', p_arco_request_id,
    'anonymized_at', v_now
  );
END;
$function$;

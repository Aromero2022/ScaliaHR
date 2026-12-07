-- D64 (Phase 11, PR 3c) and D61: work in progress of a module that is off
-- stays as it is, frozen, until the module is on again.
--
--   1. workflow_object_type_modules: which module an object type belongs to.
--      Global, read-only for the app, written only by migrations or the
--      platform (postgres). It starts empty: today no type has a row, so none
--      is frozen (a type with no row belongs to no module that can go off; EC
--      is never off, D64 decision 2), and nothing changes for current data.
--   2. workflow_object_type_active(tenant, type): true unless the type
--      belongs to a module that is off in the tenant. Closed to every app role.
--   3. Hidden: workflow_my_request_ids() leaves out the requests of a module
--      that is off, so «Mis pendientes», «Tomar acción», ⌘K and the request's
--      page (all read workflow_requests through RLS) no longer show them.
--   4. Nobody acts: workflow_lock_request(), which every action on a request
--      goes through, and workflow_start() raise workflow.module_inactive.
--   5. The outbox: the claim neither relays nor expires a row of a module
--      that is off, and measures its day from the later of the row's creation
--      and the module's last change, so a notice frozen for days is sent
--      when the module is on again instead of expiring. A row whose job was
--      already in the queue comes back from notification_delivery() as
--      module.inactive: the worker calls notification_outbox_freeze(), which
--      releases it (relayed_at NULL) and moves its relay_generation, so the
--      next relay uses a new job id (the old job is done, not retried) and
--      nothing is sent or counted as a retry.

-- ─── 1. Object type → module ───────────────────────────────────────────────
CREATE TABLE public.workflow_object_type_modules (
  object_type text PRIMARY KEY CHECK (object_type ~ '^[a-z][a-z0-9_-]{1,62}$'),
  module      public.tenant_module NOT NULL CHECK (module <> 'ec'),
  created_at  timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE public.workflow_object_type_modules IS
  'D64 (PR 3c): the module a workflow object type belongs to; a type with no row belongs to none and is never frozen.';

ALTER TABLE public.workflow_object_type_modules ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.workflow_object_type_modules FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.workflow_object_type_modules FROM PUBLIC, anon, authenticated, service_role, prisma_app;
GRANT SELECT ON public.workflow_object_type_modules TO authenticated, prisma_app, service_role;
CREATE POLICY workflow_object_type_modules_select ON public.workflow_object_type_modules
  FOR SELECT TO authenticated USING (true);

-- ─── 2. Is the type's module on in the tenant? ──────────────────────────────
CREATE FUNCTION public.workflow_object_type_active(p_tenant_id uuid, p_object_type text)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT coalesce((
    SELECT public.rbp_module_active(p_tenant_id, m.module::text)
    FROM public.workflow_object_type_modules m
    WHERE m.object_type = p_object_type
  ), true);
$$;

REVOKE ALL ON FUNCTION public.workflow_object_type_active(uuid, text) FROM PUBLIC, anon, authenticated, service_role, prisma_app;

-- ─── 3. Hidden from the person's lists ──────────────────────────────────────
CREATE OR REPLACE FUNCTION public.workflow_my_request_ids(p_include_cc boolean)
 RETURNS SETOF uuid
 LANGUAGE sql
 STABLE SECURITY DEFINER ROWS 50
 SET search_path TO ''
AS $function$
  SELECT r.id FROM public.workflow_requests r
  WHERE r.tenant_id = (SELECT public.requesting_tenant_id())
    AND r.initiator_user_id = (SELECT public.current_app_user_id())
    AND public.workflow_object_type_active(r.tenant_id, r.object_type)
  UNION
  SELECT a.request_id FROM public.workflow_request_assignees a
  JOIN public.workflow_requests r ON r.tenant_id = a.tenant_id AND r.id = a.request_id
  WHERE a.tenant_id = (SELECT public.requesting_tenant_id())
    AND a.user_id = (SELECT public.current_app_user_id())
    AND (p_include_cc OR a.kind <> 'cc')
    AND public.workflow_object_type_active(r.tenant_id, r.object_type);
$function$;

-- ─── 4. Nobody acts on them ─────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.workflow_lock_request(p_tenant_id uuid, p_request_id uuid)
 RETURNS public.workflow_requests
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_request public.workflow_requests;
BEGIN
  SELECT * INTO v_request FROM public.workflow_requests r
  WHERE r.tenant_id = p_tenant_id AND r.id = p_request_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'workflow.not_found';
  END IF;
  -- D64 (PR 3c): frozen while its module is off.
  IF NOT public.workflow_object_type_active(p_tenant_id, v_request.object_type) THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'workflow.module_inactive';
  END IF;
  RETURN v_request;
END;
$function$;

CREATE OR REPLACE FUNCTION public.workflow_start(p_code text, p_object_id uuid, p_subject_user_id uuid, p_comment text DEFAULT NULL::text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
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
  -- D64 (PR 3c): no new request while the type's module is off.
  IF NOT public.workflow_object_type_active(v_session.tenant_id, v_definition.object_type) THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'workflow.module_inactive';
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
$function$;

-- ─── 5. The outbox ──────────────────────────────────────────────────────────
ALTER TABLE public.notification_outbox ADD COLUMN relay_generation integer NOT NULL DEFAULT 0
  CHECK (relay_generation >= 0);

COMMENT ON COLUMN public.notification_outbox.relay_generation IS
  'D64 (PR 3c): moves when a frozen row is released, so its next relay uses a new pg-boss job id.';

-- Its return type changes (job_id), so it is dropped and created again.
DROP FUNCTION public.notification_outbox_claim(integer);

CREATE FUNCTION public.notification_outbox_claim(p_limit integer)
 RETURNS TABLE(id uuid, expired boolean, job_id uuid)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_limit integer := least(greatest(coalesce(p_limit, 1), 1), 500);
BEGIN
  BEGIN
    DELETE FROM public.notification_outbox o
    WHERE o.id IN (
      SELECT c.id FROM public.notification_outbox c
      WHERE c.status <> 'pending' AND c.processed_at < now() - interval '90 days'
      ORDER BY c.processed_at
      LIMIT v_limit
      FOR UPDATE SKIP LOCKED
    );
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'notification_outbox_claim: retention skipped (%)', SQLSTATE;
  END;

  -- D64 (PR 3c): a row of a module that is off is neither expired nor
  -- relayed; its day starts again when the module changes.
  RETURN QUERY
  WITH stale AS (
    SELECT o.id FROM public.notification_outbox o
    LEFT JOIN public.workflow_requests r ON r.tenant_id = o.tenant_id AND r.id = o.workflow_request_id
    LEFT JOIN public.workflow_object_type_modules m ON m.object_type = r.object_type
    LEFT JOIN public.tenant_modules tm ON tm.tenant_id = o.tenant_id AND tm.module = m.module
    WHERE o.status = 'pending'
      AND greatest(o.created_at, tm.updated_at) < now() - interval '1 day'
      AND (m.module IS NULL OR public.rbp_module_active(o.tenant_id, m.module::text))
    ORDER BY o.created_at
    LIMIT v_limit
    FOR UPDATE OF o SKIP LOCKED
  ), closed AS (
    UPDATE public.notification_outbox o
    SET status = 'failed', processed_at = now(), error_code = 'outbox.expired'
    FROM stale WHERE o.id = stale.id
    RETURNING o.id
  )
  SELECT closed.id, true, closed.id FROM closed;

  RETURN QUERY
  WITH claimed AS (
    SELECT o.id FROM public.notification_outbox o
    LEFT JOIN public.workflow_requests r ON r.tenant_id = o.tenant_id AND r.id = o.workflow_request_id
    LEFT JOIN public.workflow_object_type_modules m ON m.object_type = r.object_type
    LEFT JOIN public.tenant_modules tm ON tm.tenant_id = o.tenant_id AND tm.module = m.module
    WHERE o.status = 'pending'
      AND greatest(o.created_at, tm.updated_at) >= now() - interval '1 day'
      AND (o.relayed_at IS NULL OR o.relayed_at < now() - interval '15 minutes')
      AND (m.module IS NULL OR public.rbp_module_active(o.tenant_id, m.module::text))
    ORDER BY o.created_at
    LIMIT v_limit
    FOR UPDATE OF o SKIP LOCKED
  ), relayed AS (
    UPDATE public.notification_outbox o SET relayed_at = now()
    FROM claimed WHERE o.id = claimed.id
    RETURNING o.id, o.relay_generation
  )
  SELECT relayed.id, false,
         CASE WHEN relayed.relay_generation = 0 THEN relayed.id
              ELSE md5(relayed.id::text || ':' || relayed.relay_generation)::uuid END
  FROM relayed;
END;
$function$;

REVOKE ALL ON FUNCTION public.notification_outbox_claim(integer) FROM PUBLIC, anon, authenticated, service_role, prisma_app;
GRANT EXECUTE ON FUNCTION public.notification_outbox_claim(integer) TO worker_app;

CREATE OR REPLACE FUNCTION public.notification_delivery(p_outbox_id uuid)
 RETURNS TABLE(outcome text, tenant_id uuid, tenant_slug text, channel public.notification_channel, event_type text, workflow_request_id uuid, recipient_user_id uuid, recipient_email text, time_zone text, created_at timestamp with time zone, suppress_code text, unsubscribe_version integer)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  SELECT
    d.outcome, d.tenant_id, d.slug, d.channel, d.event_type, d.workflow_request_id, d.recipient_user_id,
    CASE WHEN d.outcome = 'deliver' THEN d.recipient_email END, d.time_zone, d.created_at,
    CASE
      WHEN d.outcome <> 'deliver' THEN NULL
      WHEN d.event_type IN ('workflow.assigned', 'workflow.contributor') AND NOT EXISTS (
        SELECT 1 FROM public.workflow_request_assignees a
        WHERE a.tenant_id = d.tenant_id AND a.request_id = d.workflow_request_id
          AND a.user_id = d.recipient_user_id AND a.released_at IS NULL
          AND a.kind = CASE d.event_type WHEN 'workflow.assigned' THEN 'approver'::public.workflow_assignment_kind
                                         ELSE 'contributor'::public.workflow_assignment_kind END
      ) THEN 'request.closed'
      WHEN d.event_type <> 'workflow.assigned' AND coalesce(
        (SELECT p.enabled FROM public.notification_preferences p
         WHERE p.tenant_id = d.tenant_id AND p.user_id = d.recipient_user_id
           AND p.event_type = d.event_type AND p.channel = d.channel),
        (SELECT p.enabled FROM public.notification_preferences p
         WHERE p.tenant_id = d.tenant_id AND p.user_id IS NULL
           AND p.event_type = d.event_type AND p.channel = d.channel),
        true
      ) = false THEN 'preference.off'
    END,
    coalesce(
      (SELECT p.unsubscribe_version FROM public.notification_preferences p
       WHERE p.tenant_id = d.tenant_id AND p.user_id = d.recipient_user_id
         AND p.event_type = d.event_type AND p.channel = 'email'),
      0
    )
  FROM (
    SELECT
      CASE
        WHEN o.status <> 'pending' THEN 'skip'
        WHEN t.suspended_at IS NOT NULL THEN 'tenant.suspended'
        -- D64 (PR 3c): frozen, not closed: the worker releases it (notification_outbox_freeze).
        WHEN r.id IS NOT NULL AND NOT public.workflow_object_type_active(o.tenant_id, r.object_type) THEN 'module.inactive'
        WHEN u.id IS NULL OR u.status <> 'ACTIVE' OR u.deleted_at IS NOT NULL OR u.is_anonymized THEN 'recipient.inactive'
        ELSE 'deliver'
      END AS outcome,
      o.tenant_id, t.slug, o.channel, o.event_type, o.workflow_request_id, o.recipient_user_id,
      CASE WHEN o.status = 'pending' AND o.channel = 'email' AND t.suspended_at IS NULL
            AND u.status = 'ACTIVE' AND u.deleted_at IS NULL AND NOT u.is_anonymized
           THEN u.email END AS recipient_email,
      (SELECT c.value_json #>> '{}' FROM public.system_configurations c
       WHERE c.tenant_id = o.tenant_id AND c.key = 'platform.timezone') AS time_zone,
      o.created_at
    FROM public.notification_outbox o
    JOIN public.tenants t ON t.id = o.tenant_id
    LEFT JOIN public.users u ON u.tenant_id = o.tenant_id AND u.id = o.recipient_user_id
    LEFT JOIN public.workflow_requests r ON r.tenant_id = o.tenant_id AND r.id = o.workflow_request_id
    WHERE o.id = p_outbox_id
  ) d;
$function$;

-- Releases a pending row whose delivery answered module.inactive: no send, no
-- retry counted; the claim relays it again, with a new job id, once the module
-- is on. The module is not asked again here: if it came back on between the
-- delivery and this call, the row is released all the same and the next claim
-- relays it at once under the new id (with the old id, pg-boss would keep the
-- completed job and the notice would wait for its day to expire). False only
-- when the row is no longer pending.
CREATE FUNCTION public.notification_outbox_freeze(p_outbox_id uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  UPDATE public.notification_outbox o
  SET relayed_at = NULL, relay_generation = o.relay_generation + 1
  WHERE o.id = p_outbox_id AND o.status = 'pending';
  RETURN FOUND;
END;
$$;

REVOKE ALL ON FUNCTION public.notification_outbox_freeze(uuid) FROM PUBLIC, anon, authenticated, service_role, prisma_app;
GRANT EXECUTE ON FUNCTION public.notification_outbox_freeze(uuid) TO worker_app;

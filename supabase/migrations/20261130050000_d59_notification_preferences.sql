-- D59 (Phase 10, PR 4): notification preferences and unsubscribing.
--
--   1. notification_preferences: one row per person, event type and channel
--      (the person's choice), and one per tenant, event type and channel with
--      user_id NULL (the company's default, set in the Admin Center). What
--      applies is the person's row, else the company's, else on. The critical
--      notice, workflow.assigned (what the person has to approve), can never
--      be turned off: a CHECK refuses it for every role, the owner included.
--      A choice goes back to the company's by setting enabled to NULL: rows
--      are never deleted, so unsubscribe_version only grows.
--   2. The outbox: a notice that is not sent on purpose closes as
--      'suppressed' with its reason in error_code (preference.off, or
--      request.closed for an assignment notice whose assignment is no longer
--      live), and notification_outbox_mark accepts it.
--   3. notification_delivery tells the worker whether to suppress a row and
--      the person's unsubscribe version, which the signed unsubscribe link
--      carries (the worker signs it; the web checks it).
--   4. notification_unsubscribe: the only write without a session. Only
--      prisma_app executes it, after the web checked the link's signature;
--      it takes the tenant and the person from the real outbox row, so even
--      prisma_app cannot unsubscribe anyone who was not sent that email.
--   5. The engine writes each notice for both channels, and notifies a person
--      who is both approver and contributor of a step once.
--   6. The claim deletes closed rows 90 days after they closed (retention).

-- ─── 1. notification_preferences ────────────────────────────────────────────
CREATE TABLE public.notification_preferences (
  id                  uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           uuid        NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  user_id             uuid,
  event_type          text        NOT NULL,
  channel             public.notification_channel NOT NULL,
  enabled             boolean,
  unsubscribe_version integer     NOT NULL DEFAULT 0 CHECK (unsubscribe_version >= 0),
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT notification_preferences_user_fkey FOREIGN KEY (tenant_id, user_id)
    REFERENCES public.users (tenant_id, id),
  CONSTRAINT notification_preferences_key UNIQUE NULLS NOT DISTINCT (tenant_id, user_id, event_type, channel),
  -- The same closed list as notification_outbox_event_type_known.
  CONSTRAINT notification_preferences_event_known CHECK (event_type IN (
    'workflow.assigned', 'workflow.contributor', 'workflow.cc', 'workflow.approved',
    'workflow.rejected', 'workflow.sent_back', 'workflow.cancelled', 'workflow.commented'
  )),
  CONSTRAINT notification_preferences_critical_on CHECK (event_type <> 'workflow.assigned' OR enabled IS NOT FALSE),
  CONSTRAINT notification_preferences_version_scope CHECK (
    unsubscribe_version = 0 OR (user_id IS NOT NULL AND channel = 'email')
  )
);

CREATE TRIGGER notification_preferences_updated_at BEFORE UPDATE ON public.notification_preferences
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

ALTER TABLE public.notification_preferences ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.notification_preferences FORCE ROW LEVEL SECURITY;

-- A person reads their own rows and the company's defaults; an administrator
-- does not read other people's choices. A person writes their own rows; the
-- defaults need admin.manage_config (edit), the Admin Center's permission.
CREATE POLICY notification_preferences_select ON public.notification_preferences
  FOR SELECT TO authenticated
  USING (
    tenant_id = (SELECT public.requesting_tenant_id())
    AND (user_id = (SELECT public.current_app_user_id()) OR user_id IS NULL)
  );
CREATE POLICY notification_preferences_insert ON public.notification_preferences
  FOR INSERT TO authenticated
  WITH CHECK (
    tenant_id = (SELECT public.requesting_tenant_id())
    AND (
      user_id = (SELECT public.current_app_user_id())
      OR (user_id IS NULL AND (SELECT public.rbp_has_permission('admin.manage_config', 'edit')))
    )
  );
CREATE POLICY notification_preferences_update ON public.notification_preferences
  FOR UPDATE TO authenticated
  USING (
    tenant_id = (SELECT public.requesting_tenant_id())
    AND (
      user_id = (SELECT public.current_app_user_id())
      OR (user_id IS NULL AND (SELECT public.rbp_has_permission('admin.manage_config', 'edit')))
    )
  )
  WITH CHECK (
    tenant_id = (SELECT public.requesting_tenant_id())
    AND (
      user_id = (SELECT public.current_app_user_id())
      OR (user_id IS NULL AND (SELECT public.rbp_has_permission('admin.manage_config', 'edit')))
    )
  );
-- No DELETE for anyone: going back to the company's default is enabled = NULL.
CREATE POLICY notification_preferences_no_delete ON public.notification_preferences
  AS RESTRICTIVE FOR DELETE TO PUBLIC
  USING (false);

-- Explicit, over the defaults: anon gets nothing; authenticated and prisma_app
-- (a member of authenticated, under the same policies) read every column but
-- the unsubscribe version, insert the choice's columns and change only
-- enabled. The version and the timestamps come from the database.
REVOKE ALL ON public.notification_preferences FROM anon, authenticated, prisma_app;
GRANT SELECT (id, tenant_id, user_id, event_type, channel, enabled, created_at, updated_at)
  ON public.notification_preferences TO authenticated, prisma_app;
GRANT INSERT (tenant_id, user_id, event_type, channel, enabled)
  ON public.notification_preferences TO authenticated, prisma_app;
GRANT UPDATE (enabled) ON public.notification_preferences TO authenticated, prisma_app;

-- ─── 2. The outbox's suppressed rows ────────────────────────────────────────
ALTER TABLE public.notification_outbox DROP CONSTRAINT notification_outbox_error;
ALTER TABLE public.notification_outbox ADD CONSTRAINT notification_outbox_error
  CHECK ((status IN ('failed', 'suppressed')) = (error_code IS NOT NULL));

-- Closed rows, oldest first, for the retention in the claim.
CREATE INDEX idx_notification_outbox_closed ON public.notification_outbox (processed_at)
  WHERE status <> 'pending';

-- Closes a pending row as sent, failed or suppressed (with a safe code exactly
-- when failed or suppressed). Returns false if the row was not pending.
CREATE OR REPLACE FUNCTION public.notification_outbox_mark(
  p_outbox_id uuid, p_status public.notification_outbox_status, p_error_code text
)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF p_status NOT IN ('sent', 'failed', 'suppressed') THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'notification_outbox_mark: invalid status';
  END IF;
  UPDATE public.notification_outbox o
  SET status = p_status, processed_at = now(),
      error_code = CASE WHEN p_status IN ('failed', 'suppressed') THEN p_error_code END
  WHERE o.id = p_outbox_id AND o.status = 'pending';
  RETURN FOUND;
END;
$$;

-- ─── 3. What the worker needs to deliver one row ────────────────────────────
-- As in PR 2, plus two columns. suppress_code is set only for a row to
-- deliver that must not be sent: request.closed when an assignment notice's
-- assignment is no longer live (the step ended, the request closed or it was
-- sent back), else preference.off when what applies to the person is off
-- (never for workflow.assigned). unsubscribe_version is the person's version
-- for the row's event by email (0 without a row), which the link carries.
-- The new columns go last, so a worker of the previous version still reads
-- the ones it knows.
DROP FUNCTION public.notification_delivery(uuid);
CREATE FUNCTION public.notification_delivery(p_outbox_id uuid)
RETURNS TABLE (
  outcome text, tenant_id uuid, tenant_slug text, channel public.notification_channel, event_type text,
  workflow_request_id uuid, recipient_user_id uuid, recipient_email text, time_zone text, created_at timestamptz,
  suppress_code text, unsubscribe_version integer
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT
    d.outcome, d.tenant_id, d.slug, d.channel, d.event_type, d.workflow_request_id, d.recipient_user_id,
    d.recipient_email, d.time_zone, d.created_at,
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
    WHERE o.id = p_outbox_id
  ) d;
$$;

REVOKE ALL ON FUNCTION public.notification_delivery(uuid) FROM PUBLIC, anon, authenticated, service_role, prisma_app;
GRANT EXECUTE ON FUNCTION public.notification_delivery(uuid) TO worker_app;

-- ─── 4. Unsubscribing from one notice by email, without a session ──────────
-- The web calls this only after it checked the link's signature (HMAC with a
-- server secret the worker shares) and its expiry. The function checks
-- everything again against the database: the row exists, was an email, is of
-- that event, which is not the critical one, and is less than 30 days old;
-- the host's tenant is the row's, active; the person is active; and the
-- link's version is the person's current one. Then it turns that email off
-- and moves the version on, so every outstanding link of that person and
-- event stops working (single use), and audits it as the person. Every
-- refusal answers the same 'invalid', so the answer never tells whether a
-- tenant, a row or a person exists (D21).
CREATE FUNCTION public.notification_unsubscribe(
  p_host_slug text, p_outbox_id uuid, p_event_type text, p_version integer
)
RETURNS text
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant_id uuid;
  v_user_id   uuid;
  v_pref_id   uuid;
BEGIN
  IF p_host_slug IS NULL OR p_outbox_id IS NULL OR p_event_type IS NULL OR p_version IS NULL OR p_version < 0 THEN
    RETURN 'invalid';
  END IF;

  SELECT o.tenant_id, o.recipient_user_id INTO v_tenant_id, v_user_id
  FROM public.notification_outbox o
  JOIN public.tenants t ON t.id = o.tenant_id
  JOIN public.users u ON u.tenant_id = o.tenant_id AND u.id = o.recipient_user_id
  WHERE o.id = p_outbox_id
    AND o.channel = 'email'
    AND o.event_type = p_event_type
    AND o.event_type <> 'workflow.assigned'
    AND o.created_at > now() - interval '30 days'
    AND t.slug = p_host_slug
    AND t.suspended_at IS NULL
    AND u.status = 'ACTIVE' AND u.deleted_at IS NULL AND NOT u.is_anonymized;
  IF NOT FOUND THEN
    RETURN 'invalid';
  END IF;

  IF p_version = 0 THEN
    INSERT INTO public.notification_preferences AS p (tenant_id, user_id, event_type, channel, enabled, unsubscribe_version)
    VALUES (v_tenant_id, v_user_id, p_event_type, 'email', false, 1)
    ON CONFLICT (tenant_id, user_id, event_type, channel)
      DO UPDATE SET enabled = false, unsubscribe_version = p.unsubscribe_version + 1
      WHERE p.unsubscribe_version = 0
    RETURNING p.id INTO v_pref_id;
  ELSE
    UPDATE public.notification_preferences p
    SET enabled = false, unsubscribe_version = p.unsubscribe_version + 1
    WHERE p.tenant_id = v_tenant_id AND p.user_id = v_user_id AND p.event_type = p_event_type
      AND p.channel = 'email' AND p.unsubscribe_version = p_version
    RETURNING p.id INTO v_pref_id;
  END IF;
  IF v_pref_id IS NULL THEN
    RETURN 'invalid';
  END IF;

  -- The person acted through the link, without a session: write_audit_log
  -- needs one (D25), so the entry is written here, as with ARCO (D10).
  INSERT INTO public.audit_logs (tenant_id, user_id, action, entity, entity_id, diff)
  VALUES (v_tenant_id, v_user_id, 'NOTIFICATION_UNSUBSCRIBED', 'notification_preferences', v_pref_id::text,
          jsonb_build_object('event_type', p_event_type, 'channel', 'email', 'source', 'email_link'));
  RETURN 'done';
END;
$$;

REVOKE ALL ON FUNCTION public.notification_unsubscribe(text, uuid, text, integer)
  FROM PUBLIC, anon, authenticated, service_role, worker_app;
GRANT EXECUTE ON FUNCTION public.notification_unsubscribe(text, uuid, text, integer) TO prisma_app;

-- ─── 5. The engine: both channels, and one notice per person and step ──────
CREATE OR REPLACE FUNCTION public.workflow_notify(
  p_tenant_id uuid, p_request_id uuid, p_recipient_id uuid, p_event text
)
RETURNS void
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
  INSERT INTO public.notification_outbox (tenant_id, recipient_user_id, channel, event_type, workflow_request_id)
  VALUES (p_tenant_id, p_recipient_id, 'email', p_event, p_request_id),
         (p_tenant_id, p_recipient_id, 'push', p_event, p_request_id);
$$;

-- As in PR 2, except that a contributor who is also an approver of the step
-- gets only the approver's notice.
CREATE OR REPLACE FUNCTION public.workflow_enter_step(p_tenant_id uuid, p_request_id uuid, p_position integer)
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
    AND a.released_at IS NULL AND a.kind IN ('approver', 'contributor')
    AND NOT (a.kind = 'contributor' AND EXISTS (
      SELECT 1 FROM public.workflow_request_assignees b
      WHERE b.tenant_id = a.tenant_id AND b.request_id = a.request_id AND b.step_position = a.step_position
        AND b.user_id = a.user_id AND b.kind = 'approver' AND b.released_at IS NULL
    ));
END;
$$;

-- ─── 6. Retention ───────────────────────────────────────────────────────────
-- As in PR 2, and first deletes up to p_limit rows that closed more than 90
-- days ago (sent, failed or suppressed): the outbox holds ids and states,
-- not a history. 90 days is more than the 30 days an unsubscribe link lives,
-- and notification_unsubscribe needs the row. The deletion runs in its own
-- block: if it fails, it raises a warning and the claim still relays.
CREATE OR REPLACE FUNCTION public.notification_outbox_claim(p_limit integer)
RETURNS TABLE (id uuid, expired boolean)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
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

-- D66 (Phase 11 PR 5g, section (d) «Notifications», decision 15): the texts
-- of the notices, per tenant, event and locale, versioned like a D59 workflow
-- and PR 5e's field configuration.
--
-- notification_templates: one row per version of the text of an event in a
-- locale: draft, published or retired; one live draft and one published
-- version per (tenant, event, locale). With no published version the worker
-- sends the platform's text (@scaliahr/email, PLATFORM_TEMPLATES).
--
-- A text is plain: a subject and a body with a fixed set of placeholders
-- ({{empresa}} and {{workflow}} in both, {{liga}} in the body only), filled
-- and cleaned by the worker; the link is built from the platform's base URL
-- and the request's id, never from the tenant's text. The rules below are the
-- same as @scaliahr/email's (NotificationTemplateSubject and
-- NotificationTemplateBody), which also normalize the text before saving; an
-- integration test runs one corpus through both. Lengths count UTF-16 code
-- units, as JavaScript does: a character outside the BMP counts twice.
--
-- Writers and readers:
-- - Only holders of admin.manage_notifications (view or edit) read the table,
--   drafts and published versions alike, through the Data API or prisma_app;
--   besides them, the platform's service_role, as on every tenant table. The
--   worker never reads it: notification_template_for, below, hands it the
--   published text of one pending outbox row.
-- - prisma_app writes a draft, with admin.manage_notifications (edit) and
--   AAL2, by an explicit column list: it never names a version number (the
--   guard assigns it), a status or a stamp. No role deletes: a draft is
--   discarded by deleted_at, and a RESTRICTIVE USING (false) DELETE policy
--   refuses the rest. The app writes the drafts' audit entries in the same
--   transaction (NOTIFICATION_TEMPLATE_DRAFT_CREATED, _DRAFT_UPDATED and
--   _DRAFT_DISCARDED, with the old and the new text; a discard records the old
--   text only).
-- - A published or retired version never changes, for every role, the owner
--   and SECURITY DEFINER functions included: the guard refuses any change to
--   a version that is not a live draft other than retiring a published one.
-- - notification_template_publish publishes a draft and retires the published
--   version in one transaction; notification_template_reset retires the
--   published version, so the platform's text is sent again. Publishing
--   writes its audit entry with the old and the new text; going back, with the
--   old text only (the new one is the platform's, null). SECURITY DEFINER with an empty
--   search_path; each checks the tenant, the key (edit) and requesting_aal2()
--   itself, and only prisma_app may execute them. Their owner bypasses RLS, so
--   every statement in them filters by the tenant.
--
-- Deploy order: this migration before the worker that calls
-- notification_template_for (as notification_outbox_freeze in PR 3c).

-- ─── 1. Table ──────────────────────────────────────────────────────────────

CREATE TABLE public.notification_templates (
  id           uuid        NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  tenant_id    uuid        NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  event_type   text        NOT NULL,
  locale       text        NOT NULL,
  version      integer     NOT NULL,
  status       text        NOT NULL DEFAULT 'draft',
  subject      text        NOT NULL,
  body         text        NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  created_by   uuid,
  updated_at   timestamptz NOT NULL DEFAULT now(),
  updated_by   uuid,
  published_at timestamptz,
  published_by uuid,
  retired_at   timestamptz,
  deleted_at   timestamptz,
  deleted_by   uuid,
  -- The events the engine writes (notification_outbox_event_type_known).
  CONSTRAINT notification_templates_event_type_known CHECK (event_type IN (
    'workflow.assigned', 'workflow.contributor', 'workflow.cc', 'workflow.approved',
    'workflow.rejected', 'workflow.sent_back', 'workflow.cancelled', 'workflow.commented'
  )),
  CONSTRAINT notification_templates_locale_check CHECK (locale IN ('es-MX', 'en-US')),
  CONSTRAINT notification_templates_status_check CHECK (status IN ('draft', 'published', 'retired')),
  CONSTRAINT notification_templates_version_check CHECK (version >= 1),
  CONSTRAINT notification_templates_deleted_draft CHECK (deleted_at IS NULL OR status = 'draft'),
  CONSTRAINT notification_templates_published_stamp CHECK ((status = 'draft') = (published_at IS NULL)),
  CONSTRAINT notification_templates_retired_stamp CHECK ((status = 'retired') = (retired_at IS NOT NULL)),
  -- The subject: one line of 1 to 120 code units, trimmed; no control character, line or paragraph separator,
  -- format character (Unicode 17.0 Cf: invisible, or it reorders the text; the list of @scaliahr/email's
  -- FORMAT_CHARS), no < or > (no HTML), no web or email address (only the platform's link reaches a reader: no
  -- ://, no www. and no dot between a character and two letters, as in ejemplo.com), at most two placeholders,
  -- and nothing between double braces but {{empresa}} or {{workflow}}.
  CONSTRAINT notification_templates_subject_rules CHECK (
    char_length(subject) + regexp_count(subject, '[\U00010000-\U0010FFFF]') BETWEEN 1 AND 120
    AND subject = btrim(subject)
    AND subject !~ '[\x01-\x1f\x7f-\x9f\u2028\u2029\u00ad\u0600-\u0605\u061c\u06dd\u070f\u0890\u0891\u08e2\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u206f\ufeff\ufff9-\ufffb\U000110bd\U000110cd\U00013430-\U0001343f\U0001bca0-\U0001bca3\U0001d173-\U0001d17a\U000e0001\U000e0020-\U000e007f<>]'
    AND subject !~* '://|www\.'
    AND subject !~ '[^ \n.]\.[A-Za-z]{2}'
    AND regexp_count(subject, '\{\{(empresa|workflow)\}\}') <= 2
    AND regexp_replace(subject, '\{\{(empresa|workflow)\}\}', '', 'g') !~ '\{\{|\}\}'
  ),
  -- The body: the same rules, 1 to 2000 code units, trimmed of spaces and line breaks at both ends; line breaks
  -- (\n) are kept, at most eight placeholders, and {{liga}} is one of them. No tab either: the app turns a tab
  -- into a space before it checks.
  CONSTRAINT notification_templates_body_rules CHECK (
    char_length(body) + regexp_count(body, '[\U00010000-\U0010FFFF]') BETWEEN 1 AND 2000
    AND body = btrim(body, E' \n')
    AND body !~ '[\x01-\x09\x0b-\x1f\x7f-\x9f\u2028\u2029\u00ad\u0600-\u0605\u061c\u06dd\u070f\u0890\u0891\u08e2\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u206f\ufeff\ufff9-\ufffb\U000110bd\U000110cd\U00013430-\U0001343f\U0001bca0-\U0001bca3\U0001d173-\U0001d17a\U000e0001\U000e0020-\U000e007f<>]'
    AND body !~* '://|www\.'
    AND body !~ '[^ \n.]\.[A-Za-z]{2}'
    AND regexp_count(body, '\{\{(empresa|workflow|liga)\}\}') <= 8
    AND regexp_replace(body, '\{\{(empresa|workflow|liga)\}\}', '', 'g') !~ '\{\{|\}\}'
  ),
  CONSTRAINT notification_templates_tenant_id_key UNIQUE (tenant_id, id),
  CONSTRAINT notification_templates_version_key UNIQUE (tenant_id, event_type, locale, version),
  CONSTRAINT notification_templates_created_by_fkey FOREIGN KEY (tenant_id, created_by) REFERENCES public.users(tenant_id, id),
  CONSTRAINT notification_templates_updated_by_fkey FOREIGN KEY (tenant_id, updated_by) REFERENCES public.users(tenant_id, id),
  CONSTRAINT notification_templates_published_by_fkey FOREIGN KEY (tenant_id, published_by) REFERENCES public.users(tenant_id, id),
  CONSTRAINT notification_templates_deleted_by_fkey FOREIGN KEY (tenant_id, deleted_by) REFERENCES public.users(tenant_id, id)
);

CREATE UNIQUE INDEX notification_templates_one_draft_key
  ON public.notification_templates (tenant_id, event_type, locale) WHERE status = 'draft' AND deleted_at IS NULL;
CREATE UNIQUE INDEX notification_templates_one_published_key
  ON public.notification_templates (tenant_id, event_type, locale) WHERE status = 'published';
CREATE INDEX idx_notification_templates_created_by ON public.notification_templates (tenant_id, created_by);
CREATE INDEX idx_notification_templates_updated_by ON public.notification_templates (tenant_id, updated_by);
CREATE INDEX idx_notification_templates_published_by ON public.notification_templates (tenant_id, published_by);
CREATE INDEX idx_notification_templates_deleted_by ON public.notification_templates (tenant_id, deleted_by);

COMMENT ON TABLE public.notification_templates IS
  'D66 (PR 5g): versions of a tenant''s notice text per event and locale (draft, published, retired); plain text with fixed placeholders; the worker sends only the published version.';

-- ─── 2. Guard ──────────────────────────────────────────────────────────────

CREATE FUNCTION public.notification_template_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_actor uuid := CASE WHEN public.rbp_writer_is_platform() THEN NULL ELSE public.current_app_user_id() END;
BEGIN
  IF TG_OP = 'INSERT' THEN
    -- One more than any version the pair ever had in the tenant, discarded drafts included: a number names one row
    -- for good (audit entries cite it). Two drafts at once meet the one-draft index.
    SELECT coalesce(max(t.version), 0) + 1 INTO NEW.version
    FROM public.notification_templates t
    WHERE t.tenant_id = NEW.tenant_id AND t.event_type = NEW.event_type AND t.locale = NEW.locale;
    NEW.created_at := now();
    NEW.created_by := v_actor;
    NEW.updated_at := now();
    NEW.updated_by := v_actor;
    RETURN NEW;
  END IF;

  IF (NEW.id, NEW.tenant_id, NEW.event_type, NEW.locale, NEW.version, NEW.created_at, NEW.created_by)
     IS DISTINCT FROM (OLD.id, OLD.tenant_id, OLD.event_type, OLD.locale, OLD.version, OLD.created_at, OLD.created_by) THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'notification.template_identity_frozen';
  END IF;

  IF OLD.status = 'draft' AND OLD.deleted_at IS NULL THEN
    -- A live draft changes under its policies; prisma_app holds no UPDATE on status, so only the publish function
    -- (or the platform) makes it published. A discard stamps who and when.
    IF NEW.deleted_at IS NOT NULL THEN
      NEW.deleted_at := now();
      NEW.deleted_by := v_actor;
    END IF;
    NEW.updated_at := now();
    NEW.updated_by := v_actor;
    RETURN NEW;
  END IF;

  -- A published version only goes to retired, and nothing else of it changes: not its text, not its stamps.
  IF OLD.status = 'published' AND NEW.status = 'retired'
     AND (NEW.subject, NEW.body, NEW.updated_at, NEW.updated_by, NEW.published_at, NEW.published_by,
          NEW.deleted_at, NEW.deleted_by)
         IS NOT DISTINCT FROM
         (OLD.subject, OLD.body, OLD.updated_at, OLD.updated_by, OLD.published_at, OLD.published_by,
          OLD.deleted_at, OLD.deleted_by)
  THEN
    NEW.retired_at := now();
    RETURN NEW;
  END IF;
  RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'notification.template_not_draft';
END;
$$;

CREATE TRIGGER notification_templates_guard BEFORE INSERT OR UPDATE ON public.notification_templates
  FOR EACH ROW EXECUTE FUNCTION public.notification_template_guard();

REVOKE ALL ON FUNCTION public.notification_template_guard() FROM PUBLIC, anon, authenticated, service_role, prisma_app;

-- ─── 3. Row level security and privileges ──────────────────────────────────

ALTER TABLE public.notification_templates ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.notification_templates FORCE ROW LEVEL SECURITY;

-- service_role reads every tenant's rows, as every tenant table (the platform's server key, never in the
-- client; rls-isolation.test.ts holds it for all of them), and writes nothing. No grant to worker_app: the
-- worker reads through notification_template_for.
REVOKE ALL ON public.notification_templates FROM PUBLIC, anon, authenticated, service_role, prisma_app, worker_app;
GRANT SELECT ON public.notification_templates TO authenticated, prisma_app, service_role;
GRANT INSERT (tenant_id, event_type, locale, subject, body) ON public.notification_templates TO prisma_app;
-- deleted_at: a discard.
GRANT UPDATE (subject, body, deleted_at) ON public.notification_templates TO prisma_app;

-- Drafts and published versions alike: a key holder's (the worker has its own function).
CREATE POLICY notification_templates_select ON public.notification_templates FOR SELECT TO authenticated, prisma_app
  USING (
    tenant_id = (SELECT public.requesting_tenant_id())
    AND ((SELECT public.rbp_has_permission('admin.manage_notifications', 'view'))
         OR (SELECT public.rbp_has_permission('admin.manage_notifications', 'edit')))
  );
CREATE POLICY notification_templates_rbp_insert ON public.notification_templates FOR INSERT TO prisma_app
  WITH CHECK (
    tenant_id = (SELECT public.requesting_tenant_id())
    AND status = 'draft' AND deleted_at IS NULL
    AND (SELECT public.rbp_has_permission('admin.manage_notifications', 'edit'))
    AND (SELECT public.requesting_aal2())
  );
-- deleted_at only in USING: a discard sets it.
CREATE POLICY notification_templates_rbp_update ON public.notification_templates FOR UPDATE TO prisma_app
  USING (
    tenant_id = (SELECT public.requesting_tenant_id())
    AND status = 'draft' AND deleted_at IS NULL
    AND (SELECT public.rbp_has_permission('admin.manage_notifications', 'edit'))
    AND (SELECT public.requesting_aal2())
  )
  WITH CHECK (
    tenant_id = (SELECT public.requesting_tenant_id())
    AND status = 'draft'
    AND (SELECT public.rbp_has_permission('admin.manage_notifications', 'edit'))
    AND (SELECT public.requesting_aal2())
  );

CREATE POLICY no_hard_delete_authenticated ON public.notification_templates
  AS RESTRICTIVE FOR DELETE TO authenticated, prisma_app, service_role USING (false);

-- ─── 4. Publishing a draft, and back to the platform's text ────────────────
-- Every version of the pair is locked in version order, so two publishes (or
-- a publish and a reset) never wait on each other in a cycle.

-- Who may change the published text: the tenant's session, with the key (edit) and AAL2.
CREATE FUNCTION public.notification_template_session()
RETURNS TABLE (tenant_id uuid, actor_id uuid)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  -- A pooled connection keeps an empty setting after a transaction that set claims: no session.
  IF nullif(current_setting('request.jwt.claims', true), '') IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'notification.no_session';
  END IF;
  tenant_id := public.requesting_tenant_id();
  actor_id := public.current_app_user_id();
  IF tenant_id IS NULL OR actor_id IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'notification.no_session';
  END IF;
  IF NOT public.rbp_has_permission('admin.manage_notifications', 'edit') THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'notification.template_not_allowed';
  END IF;
  IF NOT public.requesting_aal2() THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'notification.template_aal2_required';
  END IF;
  RETURN NEXT;
END;
$$;

REVOKE ALL ON FUNCTION public.notification_template_session() FROM PUBLIC, anon, authenticated, service_role, prisma_app;

-- expected_updated_at is the draft the administrator reviewed: any change since then refuses.
CREATE FUNCTION public.notification_template_publish(p_id uuid, p_expected_updated_at timestamptz)
RETURNS integer
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid;
  v_actor  uuid;
  v_event  text;
  v_locale text;
  v_draft  public.notification_templates;
  v_old    public.notification_templates;
BEGIN
  SELECT s.tenant_id, s.actor_id INTO v_tenant, v_actor FROM public.notification_template_session() s;

  -- Missing and another tenant's give the same answer (D21).
  SELECT t.event_type, t.locale INTO v_event, v_locale FROM public.notification_templates t
  WHERE t.tenant_id = v_tenant AND t.id = p_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'notification.template_not_draft';
  END IF;

  PERFORM 1 FROM public.notification_templates t
  WHERE t.tenant_id = v_tenant AND t.event_type = v_event AND t.locale = v_locale
  ORDER BY t.version
  FOR UPDATE;

  SELECT * INTO v_draft FROM public.notification_templates t
  WHERE t.tenant_id = v_tenant AND t.id = p_id;
  IF v_draft.status <> 'draft' OR v_draft.deleted_at IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'notification.template_not_draft';
  END IF;
  IF v_draft.updated_at IS DISTINCT FROM p_expected_updated_at THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'notification.template_draft_changed';
  END IF;

  -- Retire first: one published version per pair (notification_templates_one_published_key).
  UPDATE public.notification_templates t SET status = 'retired', retired_at = now()
  WHERE t.tenant_id = v_tenant AND t.event_type = v_event AND t.locale = v_locale AND t.status = 'published'
  RETURNING * INTO v_old;
  UPDATE public.notification_templates t SET status = 'published', published_at = now(), published_by = v_actor
  WHERE t.tenant_id = v_tenant AND t.id = v_draft.id;

  -- The old text is the version this one replaces; null is the platform's.
  PERFORM public.write_audit_log(
    v_tenant, v_actor, 'NOTIFICATION_TEMPLATE_PUBLISHED', 'notification_template', v_draft.id::text,
    jsonb_build_object(
      'event', v_event, 'locale', v_locale, 'version', v_draft.version, 'retired_version', v_old.version,
      'subject', jsonb_build_array(v_old.subject, v_draft.subject),
      'body', jsonb_build_array(v_old.body, v_draft.body)));
  RETURN v_draft.version;
END;
$$;

-- expected_id is the published version the administrator saw: if another took its place, it refuses. A live
-- draft is kept.
CREATE FUNCTION public.notification_template_reset(p_event text, p_locale text, p_expected_id uuid)
RETURNS integer
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid;
  v_actor  uuid;
  v_old    public.notification_templates;
BEGIN
  SELECT s.tenant_id, s.actor_id INTO v_tenant, v_actor FROM public.notification_template_session() s;

  PERFORM 1 FROM public.notification_templates t
  WHERE t.tenant_id = v_tenant AND t.event_type = p_event AND t.locale = p_locale
  ORDER BY t.version
  FOR UPDATE;

  SELECT * INTO v_old FROM public.notification_templates t
  WHERE t.tenant_id = v_tenant AND t.event_type = p_event AND t.locale = p_locale AND t.status = 'published';
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'notification.template_not_published';
  END IF;
  IF v_old.id IS DISTINCT FROM p_expected_id THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'notification.template_published_changed';
  END IF;

  UPDATE public.notification_templates t SET status = 'retired', retired_at = now()
  WHERE t.tenant_id = v_tenant AND t.id = v_old.id;

  PERFORM public.write_audit_log(
    v_tenant, v_actor, 'NOTIFICATION_TEMPLATE_RESET', 'notification_template', v_old.id::text,
    jsonb_build_object(
      'event', p_event, 'locale', p_locale, 'retired_version', v_old.version,
      'subject', jsonb_build_array(v_old.subject, NULL::text),
      'body', jsonb_build_array(v_old.body, NULL::text)));
  RETURN v_old.version;
END;
$$;

REVOKE ALL ON FUNCTION public.notification_template_publish(uuid, timestamptz) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.notification_template_publish(uuid, timestamptz) TO prisma_app;
REVOKE ALL ON FUNCTION public.notification_template_reset(text, text, uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.notification_template_reset(text, text, uuid) TO prisma_app;

COMMENT ON FUNCTION public.notification_template_publish(uuid, timestamptz) IS
  'D66 (PR 5g): publishes a draft of a notice text and retires the published version in one transaction (NOTIFICATION_TEMPLATE_PUBLISHED, old and new text); checks the tenant, admin.manage_notifications (edit) and AAL2; prisma_app only.';
COMMENT ON FUNCTION public.notification_template_reset(text, text, uuid) IS
  'D66 (PR 5g): retires the published notice text of an event and locale, so the platform''s text is sent again (NOTIFICATION_TEMPLATE_RESET, old text); checks the tenant, admin.manage_notifications (edit) and AAL2; prisma_app only.';

-- ─── 5. What the worker sends ──────────────────────────────────────────────
-- For one pending outbox row: the published text of its event in the locale
-- the worker asks for (both null: the platform's), and the name of the
-- request's workflow (null: a row with no request). Never the request's data
-- (D59): the message carries the event and a link. No row once the outbox row
-- is no longer pending.
CREATE FUNCTION public.notification_template_for(p_outbox_id uuid, p_locale text)
RETURNS TABLE (subject text, body text, workflow_name text)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT nt.subject, nt.body, d.name
  FROM public.notification_outbox o
  LEFT JOIN public.workflow_requests r ON r.tenant_id = o.tenant_id AND r.id = o.workflow_request_id
  LEFT JOIN public.workflow_definitions d ON d.tenant_id = r.tenant_id AND d.id = r.definition_id
  LEFT JOIN public.notification_templates nt
    ON nt.tenant_id = o.tenant_id AND nt.event_type = o.event_type AND nt.locale = p_locale AND nt.status = 'published'
  WHERE o.id = p_outbox_id AND o.status = 'pending';
$$;

REVOKE ALL ON FUNCTION public.notification_template_for(uuid, text) FROM PUBLIC, anon, authenticated, service_role, prisma_app;
GRANT EXECUTE ON FUNCTION public.notification_template_for(uuid, text) TO worker_app;

COMMENT ON FUNCTION public.notification_template_for(uuid, text) IS
  'D66 (PR 5g): the published notice text of a pending outbox row''s event in a locale (null: the platform''s) and its workflow''s name; never the request''s data (D59); worker_app only.';

-- ─── 6. The language of the emails, for the editor ─────────────────────────
-- The worker writes a tenant's notices in its platform.locale (email_branding,
-- D20); the editor says which, so the administrator edits the texts that are
-- sent. system_configurations is read by tenant administrators only, so the
-- web reads this one value as D42 reads the time zone: prisma_app, with the
-- tenant id of the verified token, never the person's input. The raw value
-- ('es' or 'en'; anything else is es-MX, as for the worker), or null when the
-- tenant has no platform.locale row, which the app reads as es-MX too
-- (templateLocaleOf).
CREATE FUNCTION public.tenant_email_locale(p_tenant_id uuid)
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT c.value_json #>> '{}'
  FROM public.system_configurations c
  WHERE c.tenant_id = p_tenant_id
    AND c.key = 'platform.locale';
$$;

REVOKE ALL ON FUNCTION public.tenant_email_locale(uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.tenant_email_locale(uuid) TO prisma_app;

COMMENT ON FUNCTION public.tenant_email_locale(uuid) IS
  'D66 (PR 5g): a tenant''s platform.locale, the language of its notices, for the notice editor (as D42''s tenant_time_zone); prisma_app only.';

-- D59 — Workflow model (Phase 10, PR 1)
--
-- Only the model: definitions versioned per tenant, their ordered steps, the
-- contributors and CC of each step, one request per change, the immutable
-- log of every action and the notification outbox. No engine, no screen and
-- no worker consumer here: the engine and the outbox relay arrive in PR 2,
-- and each PR that writes requests, actions or the outbox opens exactly the
-- privileges it needs.
--
--   1. Enums. Their Spanish labels live in src/lib/i18n/es-MX.ts (D42).
--   2. workflow_definitions: (code, version) per tenant; at most one
--      published version per code. Only a draft is editable.
--   3. workflow_steps and workflow_step_participants: one approver per step,
--      contributors and CC per step; editable only while the definition is a
--      draft, so a published route never changes.
--   4. workflow_requests: one per changed object, pinned to the definition
--      version it started with.
--   5. workflow_actions: append-only. No role of the app may update or
--      delete a row.
--   6. notification_outbox: closed to every role of the app until PR 2.
--
-- Every table has tenant_id, ENABLE + FORCE RLS, foreign keys within the same
-- tenant ((tenant_id, x) -> (tenant_id, id)) and no DELETE for anon,
-- authenticated or prisma_app (D46). Configuration is read and written with
-- admin.manage_config (edit), the key of Admin Center's configuration (D59).
-- D22: additive only (new types and tables), safe for the running image and
-- the rollback image.

-- ─── 1. Enums ───────────────────────────────────────────────────────────────
CREATE TYPE public.workflow_definition_status AS ENUM ('draft', 'published', 'retired');
-- Who approves a step, or who is a contributor or CC of it. The first value
-- needs no target column.
CREATE TYPE public.workflow_assignee_type AS ENUM (
  'direct_manager', 'second_manager', 'rbp_role', 'dynamic_group', 'person'
);
CREATE TYPE public.workflow_participant_role AS ENUM ('contributor', 'cc');
CREATE TYPE public.workflow_request_status AS ENUM (
  'pending', 'sent_back', 'approved', 'rejected', 'cancelled'
);
-- submit and cancel are the initiator's (send or resend after a send back,
-- and withdraw); approve, reject, send_back and delegate are the approver's;
-- comment is anyone's on the request, contributors included.
CREATE TYPE public.workflow_action_type AS ENUM (
  'submit', 'approve', 'reject', 'send_back', 'comment', 'delegate', 'cancel'
);
CREATE TYPE public.notification_channel AS ENUM ('email', 'push');
CREATE TYPE public.notification_outbox_status AS ENUM ('pending', 'sent', 'failed');

-- ─── 2. Definitions ─────────────────────────────────────────────────────────
-- code is the stable key of a workflow across its versions and across the
-- environments of a customer (D58 transport); object_type names the kind of
-- object its requests change (e.g. ec_personal_information).
CREATE TABLE public.workflow_definitions (
  id           uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid        NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  code         text        NOT NULL CHECK (code ~ '^[a-z][a-z0-9_-]{1,62}$'),
  version      integer     NOT NULL DEFAULT 1 CHECK (version >= 1),
  name         text        NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 200),
  description  text        CHECK (char_length(description) <= 2000),
  object_type  text        NOT NULL CHECK (object_type ~ '^[a-z][a-z0-9_-]{1,62}$'),
  status       public.workflow_definition_status NOT NULL DEFAULT 'draft',
  published_at timestamptz,
  retired_at   timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  -- Soft delete, for drafts only: a published version is retired, never deleted.
  deleted_at   timestamptz,
  CONSTRAINT workflow_definitions_tenant_id_id_key UNIQUE (tenant_id, id),
  CONSTRAINT workflow_definitions_tenant_id_id_object_type_key UNIQUE (tenant_id, id, object_type),
  CONSTRAINT workflow_definitions_published CHECK ((status = 'draft') = (published_at IS NULL)),
  CONSTRAINT workflow_definitions_retired CHECK ((status = 'retired') = (retired_at IS NOT NULL)),
  CONSTRAINT workflow_definitions_retired_after_published CHECK (retired_at IS NULL OR retired_at >= published_at),
  CONSTRAINT workflow_definitions_deleted_draft CHECK (deleted_at IS NULL OR status = 'draft')
);

CREATE UNIQUE INDEX workflow_definitions_code_version_key
  ON public.workflow_definitions (tenant_id, code, version) WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX workflow_definitions_one_published_key
  ON public.workflow_definitions (tenant_id, code) WHERE status = 'published';
CREATE INDEX idx_workflow_definitions_tenant_status
  ON public.workflow_definitions (tenant_id, status);

-- ─── 3. Steps and their participants ────────────────────────────────────────
-- The target columns match the assignee type: none for the two managers
-- (resolved from the subject's current job record), exactly the one that
-- names the role, the group or the person otherwise.
CREATE TABLE public.workflow_steps (
  id            uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid        NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  definition_id uuid        NOT NULL,
  position      integer     NOT NULL CHECK (position >= 1),
  assignee_type public.workflow_assignee_type NOT NULL,
  role_id       uuid,
  group_id      uuid,
  user_id       uuid,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  deleted_at    timestamptz,
  CONSTRAINT workflow_steps_tenant_id_id_key UNIQUE (tenant_id, id),
  CONSTRAINT workflow_steps_definition_fkey FOREIGN KEY (tenant_id, definition_id)
    REFERENCES public.workflow_definitions (tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT workflow_steps_role_fkey FOREIGN KEY (tenant_id, role_id)
    REFERENCES public.permission_roles (tenant_id, id),
  CONSTRAINT workflow_steps_group_fkey FOREIGN KEY (tenant_id, group_id)
    REFERENCES public.permission_groups (tenant_id, id),
  CONSTRAINT workflow_steps_user_fkey FOREIGN KEY (tenant_id, user_id)
    REFERENCES public.users (tenant_id, id),
  CONSTRAINT workflow_steps_assignee_target CHECK (
    CASE assignee_type
      WHEN 'direct_manager' THEN num_nonnulls(role_id, group_id, user_id) = 0
      WHEN 'second_manager' THEN num_nonnulls(role_id, group_id, user_id) = 0
      WHEN 'rbp_role'       THEN role_id IS NOT NULL AND num_nonnulls(role_id, group_id, user_id) = 1
      WHEN 'dynamic_group'  THEN group_id IS NOT NULL AND num_nonnulls(role_id, group_id, user_id) = 1
      WHEN 'person'         THEN user_id IS NOT NULL AND num_nonnulls(role_id, group_id, user_id) = 1
      ELSE false
    END
  )
);

CREATE UNIQUE INDEX workflow_steps_position_key
  ON public.workflow_steps (tenant_id, definition_id, position) WHERE deleted_at IS NULL;
CREATE INDEX idx_workflow_steps_definition ON public.workflow_steps (tenant_id, definition_id);
CREATE INDEX idx_workflow_steps_role ON public.workflow_steps (tenant_id, role_id);
CREATE INDEX idx_workflow_steps_group ON public.workflow_steps (tenant_id, group_id);
CREATE INDEX idx_workflow_steps_user ON public.workflow_steps (tenant_id, user_id);

CREATE TABLE public.workflow_step_participants (
  id               uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid        NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  step_id          uuid        NOT NULL,
  participant_role public.workflow_participant_role NOT NULL,
  assignee_type    public.workflow_assignee_type NOT NULL,
  role_id          uuid,
  group_id         uuid,
  user_id          uuid,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  deleted_at       timestamptz,
  CONSTRAINT workflow_step_participants_step_fkey FOREIGN KEY (tenant_id, step_id)
    REFERENCES public.workflow_steps (tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT workflow_step_participants_role_fkey FOREIGN KEY (tenant_id, role_id)
    REFERENCES public.permission_roles (tenant_id, id),
  CONSTRAINT workflow_step_participants_group_fkey FOREIGN KEY (tenant_id, group_id)
    REFERENCES public.permission_groups (tenant_id, id),
  CONSTRAINT workflow_step_participants_user_fkey FOREIGN KEY (tenant_id, user_id)
    REFERENCES public.users (tenant_id, id),
  CONSTRAINT workflow_step_participants_assignee_target CHECK (
    CASE assignee_type
      WHEN 'direct_manager' THEN num_nonnulls(role_id, group_id, user_id) = 0
      WHEN 'second_manager' THEN num_nonnulls(role_id, group_id, user_id) = 0
      WHEN 'rbp_role'       THEN role_id IS NOT NULL AND num_nonnulls(role_id, group_id, user_id) = 1
      WHEN 'dynamic_group'  THEN group_id IS NOT NULL AND num_nonnulls(role_id, group_id, user_id) = 1
      WHEN 'person'         THEN user_id IS NOT NULL AND num_nonnulls(role_id, group_id, user_id) = 1
      ELSE false
    END
  )
);

-- A participant appears once per step and role (NULLS NOT DISTINCT: the
-- unused target columns are NULL).
CREATE UNIQUE INDEX workflow_step_participants_once_key
  ON public.workflow_step_participants (tenant_id, step_id, participant_role, assignee_type, role_id, group_id, user_id)
  NULLS NOT DISTINCT WHERE deleted_at IS NULL;
CREATE INDEX idx_workflow_step_participants_step ON public.workflow_step_participants (tenant_id, step_id);
CREATE INDEX idx_workflow_step_participants_role ON public.workflow_step_participants (tenant_id, role_id);
CREATE INDEX idx_workflow_step_participants_group ON public.workflow_step_participants (tenant_id, group_id);
CREATE INDEX idx_workflow_step_participants_user ON public.workflow_step_participants (tenant_id, user_id);

-- ─── 4. Requests ────────────────────────────────────────────────────────────
-- One request per change: object_id is the id of the change itself, not of
-- the person or record it changes, so a later change is another object and
-- another request. Where the proposed change lives until it is approved, and
-- how it is applied, is the engine's (PR 2).
-- A request is pinned to the definition version it started with; the
-- composite key also pins its object_type to the definition's. subject_user_id is the person the change
-- is about: the managers of a step are resolved from that person.
-- current_step_position is the step the request is at, or the one it closed at.
-- References to people, requests and definitions are ON DELETE NO ACTION:
-- deleting one that a row cites fails (23503). A request and its log leave
-- only with their tenant, through the CASCADE of tenant_id.
CREATE TABLE public.workflow_requests (
  id                    uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id             uuid        NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  definition_id         uuid        NOT NULL,
  object_type           text        NOT NULL,
  object_id             uuid        NOT NULL,
  initiator_user_id     uuid        NOT NULL,
  subject_user_id       uuid        NOT NULL,
  status                public.workflow_request_status NOT NULL DEFAULT 'pending',
  current_step_position integer     NOT NULL DEFAULT 1 CHECK (current_step_position >= 1),
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  completed_at          timestamptz,
  CONSTRAINT workflow_requests_tenant_id_id_key UNIQUE (tenant_id, id),
  CONSTRAINT workflow_requests_one_per_object_key UNIQUE (tenant_id, object_type, object_id),
  CONSTRAINT workflow_requests_definition_fkey FOREIGN KEY (tenant_id, definition_id, object_type)
    REFERENCES public.workflow_definitions (tenant_id, id, object_type),
  CONSTRAINT workflow_requests_initiator_fkey FOREIGN KEY (tenant_id, initiator_user_id)
    REFERENCES public.users (tenant_id, id),
  CONSTRAINT workflow_requests_subject_fkey FOREIGN KEY (tenant_id, subject_user_id)
    REFERENCES public.users (tenant_id, id),
  CONSTRAINT workflow_requests_completed CHECK (
    (status IN ('approved', 'rejected', 'cancelled')) = (completed_at IS NOT NULL)
  )
);

CREATE INDEX idx_workflow_requests_tenant_status ON public.workflow_requests (tenant_id, status);
CREATE INDEX idx_workflow_requests_definition
  ON public.workflow_requests (tenant_id, definition_id, object_type);
CREATE INDEX idx_workflow_requests_initiator ON public.workflow_requests (tenant_id, initiator_user_id);
CREATE INDEX idx_workflow_requests_subject ON public.workflow_requests (tenant_id, subject_user_id);

-- ─── 5. Action log ──────────────────────────────────────────────────────────
-- One row per action, never updated or deleted. A delegation names whom it
-- delegates to; a comment carries its text.
CREATE TABLE public.workflow_actions (
  id                  uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           uuid        NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  request_id          uuid        NOT NULL,
  step_position       integer     NOT NULL CHECK (step_position >= 1),
  action              public.workflow_action_type NOT NULL,
  actor_user_id       uuid        NOT NULL,
  delegate_to_user_id uuid,
  comment             text        CHECK (char_length(comment) <= 4000),
  created_at          timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT workflow_actions_request_fkey FOREIGN KEY (tenant_id, request_id)
    REFERENCES public.workflow_requests (tenant_id, id),
  CONSTRAINT workflow_actions_actor_fkey FOREIGN KEY (tenant_id, actor_user_id)
    REFERENCES public.users (tenant_id, id),
  CONSTRAINT workflow_actions_delegate_fkey FOREIGN KEY (tenant_id, delegate_to_user_id)
    REFERENCES public.users (tenant_id, id),
  CONSTRAINT workflow_actions_delegate CHECK ((action = 'delegate') = (delegate_to_user_id IS NOT NULL)),
  CONSTRAINT workflow_actions_comment CHECK (
    action <> 'comment' OR (comment IS NOT NULL AND char_length(btrim(comment)) >= 1)
  )
);

CREATE INDEX idx_workflow_actions_request ON public.workflow_actions (tenant_id, request_id, created_at);
CREATE INDEX idx_workflow_actions_actor ON public.workflow_actions (tenant_id, actor_user_id);
CREATE INDEX idx_workflow_actions_delegate ON public.workflow_actions (tenant_id, delegate_to_user_id);

-- ─── 6. Notification outbox ─────────────────────────────────────────────────
-- Written in the same transaction as the action that causes it and relayed
-- by the worker (PR 2) to the email.send queue (D20) or the push adapter.
-- It holds ids and the event type, no personal data: the worker builds the
-- message when it sends it. error_code admits only a lowercase identifier;
-- the worker writes codes, never raw messages (D27).
CREATE TABLE public.notification_outbox (
  id                  uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           uuid        NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  recipient_user_id   uuid        NOT NULL,
  channel             public.notification_channel NOT NULL,
  event_type          text        NOT NULL CHECK (event_type ~ '^[a-z][a-z0-9_.-]{1,62}$'),
  workflow_request_id uuid,
  status              public.notification_outbox_status NOT NULL DEFAULT 'pending',
  error_code          text        CHECK (error_code ~ '^[a-z][a-z0-9_.-]{1,62}$'),
  created_at          timestamptz NOT NULL DEFAULT now(),
  processed_at        timestamptz,
  CONSTRAINT notification_outbox_recipient_fkey FOREIGN KEY (tenant_id, recipient_user_id)
    REFERENCES public.users (tenant_id, id),
  CONSTRAINT notification_outbox_request_fkey FOREIGN KEY (tenant_id, workflow_request_id)
    REFERENCES public.workflow_requests (tenant_id, id),
  CONSTRAINT notification_outbox_processed CHECK ((status = 'pending') = (processed_at IS NULL)),
  CONSTRAINT notification_outbox_error CHECK ((status = 'failed') = (error_code IS NOT NULL))
);

CREATE INDEX idx_notification_outbox_tenant_status ON public.notification_outbox (tenant_id, status);
CREATE INDEX idx_notification_outbox_recipient ON public.notification_outbox (tenant_id, recipient_user_id);
CREATE INDEX idx_notification_outbox_request ON public.notification_outbox (tenant_id, workflow_request_id);

-- ─── 7. Row level security ──────────────────────────────────────────────────
ALTER TABLE public.workflow_definitions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.workflow_definitions FORCE ROW LEVEL SECURITY;
ALTER TABLE public.workflow_steps ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.workflow_steps FORCE ROW LEVEL SECURITY;
ALTER TABLE public.workflow_step_participants ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.workflow_step_participants FORCE ROW LEVEL SECURITY;
ALTER TABLE public.workflow_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.workflow_requests FORCE ROW LEVEL SECURITY;
ALTER TABLE public.workflow_actions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.workflow_actions FORCE ROW LEVEL SECURITY;
ALTER TABLE public.notification_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.notification_outbox FORCE ROW LEVEL SECURITY;

-- Configuration: read and written with admin.manage_config (edit). Inserts
-- are drafts; updates touch drafts only and keep them drafts, so publishing
-- and retiring stay outside the Data API (a function of a later PR does it).
-- Setting deleted_at on a draft is its soft delete; it cannot be undone.
CREATE POLICY workflow_definitions_select ON public.workflow_definitions
  FOR SELECT TO authenticated
  USING (tenant_id = (SELECT public.requesting_tenant_id())
    AND (SELECT public.rbp_has_permission('admin.manage_config', 'edit')));
CREATE POLICY workflow_definitions_insert ON public.workflow_definitions
  FOR INSERT TO authenticated
  WITH CHECK (tenant_id = (SELECT public.requesting_tenant_id())
    AND (SELECT public.rbp_has_permission('admin.manage_config', 'edit'))
    AND status = 'draft' AND deleted_at IS NULL);
CREATE POLICY workflow_definitions_update ON public.workflow_definitions
  FOR UPDATE TO authenticated
  USING (tenant_id = (SELECT public.requesting_tenant_id())
    AND (SELECT public.rbp_has_permission('admin.manage_config', 'edit'))
    AND status = 'draft' AND deleted_at IS NULL)
  WITH CHECK (tenant_id = (SELECT public.requesting_tenant_id())
    AND (SELECT public.rbp_has_permission('admin.manage_config', 'edit'))
    AND status = 'draft');

-- Steps and participants follow their definition: writable only while it is
-- a live draft (the subquery reads it under its own policy, as the caller).
CREATE POLICY workflow_steps_select ON public.workflow_steps
  FOR SELECT TO authenticated
  USING (tenant_id = (SELECT public.requesting_tenant_id())
    AND (SELECT public.rbp_has_permission('admin.manage_config', 'edit')));
CREATE POLICY workflow_steps_insert ON public.workflow_steps
  FOR INSERT TO authenticated
  WITH CHECK (tenant_id = (SELECT public.requesting_tenant_id())
    AND (SELECT public.rbp_has_permission('admin.manage_config', 'edit'))
    AND deleted_at IS NULL
    AND EXISTS (
      SELECT 1 FROM public.workflow_definitions d
      WHERE d.tenant_id = workflow_steps.tenant_id AND d.id = workflow_steps.definition_id
        AND d.status = 'draft' AND d.deleted_at IS NULL));
CREATE POLICY workflow_steps_update ON public.workflow_steps
  FOR UPDATE TO authenticated
  USING (tenant_id = (SELECT public.requesting_tenant_id())
    AND (SELECT public.rbp_has_permission('admin.manage_config', 'edit'))
    AND deleted_at IS NULL
    AND EXISTS (
      SELECT 1 FROM public.workflow_definitions d
      WHERE d.tenant_id = workflow_steps.tenant_id AND d.id = workflow_steps.definition_id
        AND d.status = 'draft' AND d.deleted_at IS NULL))
  WITH CHECK (tenant_id = (SELECT public.requesting_tenant_id())
    AND (SELECT public.rbp_has_permission('admin.manage_config', 'edit'))
    AND EXISTS (
      SELECT 1 FROM public.workflow_definitions d
      WHERE d.tenant_id = workflow_steps.tenant_id AND d.id = workflow_steps.definition_id
        AND d.status = 'draft' AND d.deleted_at IS NULL));

CREATE POLICY workflow_step_participants_select ON public.workflow_step_participants
  FOR SELECT TO authenticated
  USING (tenant_id = (SELECT public.requesting_tenant_id())
    AND (SELECT public.rbp_has_permission('admin.manage_config', 'edit')));
CREATE POLICY workflow_step_participants_insert ON public.workflow_step_participants
  FOR INSERT TO authenticated
  WITH CHECK (tenant_id = (SELECT public.requesting_tenant_id())
    AND (SELECT public.rbp_has_permission('admin.manage_config', 'edit'))
    AND deleted_at IS NULL
    AND EXISTS (
      SELECT 1 FROM public.workflow_steps s
      JOIN public.workflow_definitions d ON d.tenant_id = s.tenant_id AND d.id = s.definition_id
      WHERE s.tenant_id = workflow_step_participants.tenant_id AND s.id = workflow_step_participants.step_id
        AND s.deleted_at IS NULL AND d.status = 'draft' AND d.deleted_at IS NULL));
CREATE POLICY workflow_step_participants_update ON public.workflow_step_participants
  FOR UPDATE TO authenticated
  USING (tenant_id = (SELECT public.requesting_tenant_id())
    AND (SELECT public.rbp_has_permission('admin.manage_config', 'edit'))
    AND deleted_at IS NULL
    AND EXISTS (
      SELECT 1 FROM public.workflow_steps s
      JOIN public.workflow_definitions d ON d.tenant_id = s.tenant_id AND d.id = s.definition_id
      WHERE s.tenant_id = workflow_step_participants.tenant_id AND s.id = workflow_step_participants.step_id
        AND s.deleted_at IS NULL AND d.status = 'draft' AND d.deleted_at IS NULL))
  WITH CHECK (tenant_id = (SELECT public.requesting_tenant_id())
    AND (SELECT public.rbp_has_permission('admin.manage_config', 'edit'))
    AND EXISTS (
      SELECT 1 FROM public.workflow_steps s
      JOIN public.workflow_definitions d ON d.tenant_id = s.tenant_id AND d.id = s.definition_id
      WHERE s.tenant_id = workflow_step_participants.tenant_id AND s.id = workflow_step_participants.step_id
        AND s.deleted_at IS NULL AND d.status = 'draft' AND d.deleted_at IS NULL));

-- Requests: the initiator reads their own. Approvers, contributors and CC
-- get their read with the inbox (PR 3); nobody writes through the Data API
-- until the engine (PR 2).
CREATE POLICY workflow_requests_select ON public.workflow_requests
  FOR SELECT TO authenticated
  USING (tenant_id = (SELECT public.requesting_tenant_id())
    AND initiator_user_id = (SELECT public.current_app_user_id()));

-- The log is read with its request. The RESTRICTIVE policies, for every role
-- (PUBLIC), keep UPDATE and DELETE closed even if a later grant opened them;
-- only roles with BYPASSRLS (the migration owner, service_role) are outside
-- RLS, as with audit_logs.
CREATE POLICY workflow_actions_select ON public.workflow_actions
  FOR SELECT TO authenticated
  USING (tenant_id = (SELECT public.requesting_tenant_id())
    AND EXISTS (
      SELECT 1 FROM public.workflow_requests r
      WHERE r.tenant_id = workflow_actions.tenant_id AND r.id = workflow_actions.request_id));
CREATE POLICY workflow_actions_no_update ON public.workflow_actions
  AS RESTRICTIVE FOR UPDATE TO PUBLIC
  USING (false) WITH CHECK (false);
CREATE POLICY workflow_actions_no_delete ON public.workflow_actions
  AS RESTRICTIVE FOR DELETE TO PUBLIC
  USING (false);

-- The outbox is the worker's (PR 2). No role of the app reaches it: anon and
-- authenticated (and prisma_app, a member of authenticated) have no grant and
-- this RESTRICTIVE policy; worker_app has no grant.
CREATE POLICY notification_outbox_no_direct_access ON public.notification_outbox
  AS RESTRICTIVE FOR ALL TO anon, authenticated
  USING (false) WITH CHECK (false);

-- ─── 8. Privileges ──────────────────────────────────────────────────────────
-- Explicit, over the defaults: anon gets nothing; authenticated and
-- prisma_app (a member of authenticated, under the same policies) get what
-- the policies above allow. INSERT and UPDATE are limited to the columns a
-- draft may set: ids, states and timestamps other than updated_at and
-- deleted_at come from the database. DELETE stays revoked (D46); TRUNCATE,
-- TRIGGER, REFERENCES and MAINTAIN too (D25).
REVOKE ALL ON public.workflow_definitions, public.workflow_steps, public.workflow_step_participants,
  public.workflow_requests, public.workflow_actions, public.notification_outbox
  FROM anon, authenticated, prisma_app;

GRANT SELECT ON public.workflow_definitions, public.workflow_steps, public.workflow_step_participants
  TO authenticated, prisma_app;
GRANT INSERT (tenant_id, code, version, name, description, object_type)
  ON public.workflow_definitions TO authenticated, prisma_app;
GRANT INSERT (tenant_id, definition_id, position, assignee_type, role_id, group_id, user_id)
  ON public.workflow_steps TO authenticated, prisma_app;
GRANT INSERT (tenant_id, step_id, participant_role, assignee_type, role_id, group_id, user_id)
  ON public.workflow_step_participants TO authenticated, prisma_app;
GRANT UPDATE (code, version, name, description, object_type, updated_at, deleted_at)
  ON public.workflow_definitions TO authenticated, prisma_app;
GRANT UPDATE (position, assignee_type, role_id, group_id, user_id, updated_at, deleted_at)
  ON public.workflow_steps TO authenticated, prisma_app;
GRANT UPDATE (participant_role, assignee_type, role_id, group_id, user_id, updated_at, deleted_at)
  ON public.workflow_step_participants TO authenticated, prisma_app;

GRANT SELECT ON public.workflow_requests, public.workflow_actions TO authenticated, prisma_app;

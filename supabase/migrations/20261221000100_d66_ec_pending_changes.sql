-- D66 (Phase 11 PR 5h, decision 12): the change that waits for approval
-- (pending data, as in SuccessFactors).
--
-- PR 5f gave the event reason its workflow (event_reasons.workflow_code), but
-- nothing read it: insert_effective_record wrote every change at once. Now a
-- change of Job Information, Compensation or Personal Information whose
-- reason has a workflow is not written: it is kept here, a request is started
-- on that workflow, and it is written on the request's final approval. A
-- reason without a workflow writes at once, as before.
--
--   * ec_write_effective_record() is insert_effective_record's body with the
--     tenant and the actor as arguments, so a change can be written for the
--     person who sent it, not for whoever approves it (D59: the apply is
--     authorized by the request's state, not by the approver's role).
--     insert_effective_record() calls it with the session's tenant and user,
--     with the same grants, and now refuses a reason with a workflow
--     (ec_pending.approval_required): the Data API reaches it too. A trigger
--     refuses the same on a direct write by an app role to the EC tables, and
--     a change in place of a record whose reason has one (its reason dropped
--     or replaced included). Approval goes by the reason, as in
--     SuccessFactors: a correction in place of a record whose reason has no
--     workflow is written at once, as D63's policies let it.
--   * ec_pending_changes keeps the change: the fields it changes (the record
--     in force on its start date with the change on top, as #127 builds it,
--     minus what is equal), a fingerprint of the person's records in that
--     table when it was sent, and its outcome. ENABLE + FORCE RLS; RESTRICTIVE
--     policies refuse every INSERT, UPDATE and DELETE (only the functions
--     below, whose owner writes it). prisma_app reads every column but the
--     values and the fingerprint (service_role, the platform, too, as on
--     every tenant table), only its tenant's rows: as a participant of
--     the request (initiator, approver or contributor, D59; not a CC), or, for
--     a change that waits, as a reader of the block it changes (D47's read
--     keys over the person), the person aside. The values go to the request's
--     participants only, through ec_pending_change_values(); the employee
--     file's «Pendiente de aprobación» comes from ec_pending_blocks().
--   * ec_pending_change_submit() locks the person's open request in the table
--     and the person and table, then checks the change exactly as the write
--     would (a dry run of ec_write_effective_record, rolled back: permissions
--     over the person and per field, later_record, the published
--     configuration's required fields, picklist codes, references, the
--     reason's event), and returns a refusal with its SQLSTATE, message,
--     DETAIL and HINT, so the action explains it as it explains the immediate
--     path's (Prisma drops DETAIL). Then it starts the request (workflow_start:
--     one open request per person and table) and keeps the change, with its
--     audit entry (the fields, never the values), in the same transaction.
--   * ec_pending_change_settle(), a trigger on the request's status, acts in
--     the transaction that closes an open request: rejected (by an approver)
--     or cancelled (the initiator's withdrawal), the change is closed and
--     nothing is written;
--     approved (the final approval: workflow_approve sets it only after the
--     last step), the change is checked again and written for its initiator.
--     If the person's records changed since it was sent, it is a conflict and
--     the later change stays; if the published configuration or the
--     initiator's permissions no longer allow it, or the initiator left, it is
--     not applied. Either way the request closes as approved (its approvers
--     did approve) and the change keeps the reason. Every outcome has its
--     audit entry. A request without a change (D59's tests and e2e) closes as
--     before.
--   * The initiator never approves: the engine resolves no step to the
--     initiator (workflow_enter_step, delegate and reassign refuse them), so
--     a route whose only approver is the initiator raises workflow.no_assignee
--     at submit and nothing is kept.
--   * Delegates: a step of a request with a change that waits is delegated
--     only to someone who may read the block it changes (D59's open point).
--   * ARCO (D10): anonymizing a person empties the values of their changes;
--     a change of an anonymized or deleted person is never applied.
--   * Transport: not carried. These are data, not configuration.

-- ─── The writer, for a given tenant and actor ──────────────────────────

CREATE FUNCTION public.ec_write_effective_record(
  p_tenant_id uuid,
  p_actor_id  uuid,
  p_table     text,
  p_user_id   uuid,
  p_data      jsonb,
  p_start     date
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_key        text;
  v_table      regclass;
  v_new_id     uuid;
  v_columns    text[];
  v_unknown    text[];
  v_in_force   jsonb;
  v_all_fields boolean;
  v_refused    text[];
  v_later      boolean;
BEGIN
  IF p_table NOT IN ('ec_job_information', 'ec_compensation', 'ec_personal_information') THEN
    RAISE EXCEPTION 'Invalid table: %', p_table USING ERRCODE = '22023';
  END IF;
  v_table := format('public.%I', p_table)::regclass;

  v_key := CASE p_table
    WHEN 'ec_compensation' THEN 'ec.manage_compensation'
    ELSE 'ec.manage_employees'
  END;

  -- The self-record rule asks is_tenant_admin() of the actor: the same question, for this actor.
  IF p_tenant_id IS NULL
     OR p_actor_id IS NULL
     OR p_user_id IS NULL
     OR NOT EXISTS (
       SELECT 1 FROM public.users u WHERE u.id = p_user_id AND u.tenant_id = p_tenant_id
     )
     OR p_user_id NOT IN (
       SELECT public.rbp_user_ids(p_tenant_id, p_actor_id, v_key, 'edit'::public.rbp_action)
     )
     OR (p_user_id = p_actor_id
         AND p_table IN ('ec_compensation', 'ec_job_information')
         AND NOT EXISTS (
           SELECT 1
           FROM public.role_grants rg
           JOIN public.permission_roles pr ON pr.id = rg.role_id AND pr.tenant_id = rg.tenant_id AND pr.deleted_at IS NULL
           JOIN public.permission_groups pg ON pg.id = rg.granted_group_id AND pg.tenant_id = rg.tenant_id AND pg.deleted_at IS NULL
           JOIN public.group_members gm ON gm.group_id = rg.granted_group_id AND gm.tenant_id = rg.tenant_id AND gm.deleted_at IS NULL
           WHERE pr.is_admin_role = true
             AND rg.deleted_at IS NULL
             AND rg.tenant_id = p_tenant_id
             AND gm.user_id = p_actor_id
         )) THEN
    RAISE EXCEPTION 'Not authorized to write % for this person', p_table
      USING ERRCODE = '42501';
  END IF;

  p_data := coalesce(p_data, '{}'::jsonb);

  SELECT array_agg(k ORDER BY k) INTO v_columns
  FROM jsonb_object_keys(p_data) k;

  SELECT array_agg(k ORDER BY k) INTO v_unknown
  FROM unnest(coalesce(v_columns, '{}')) k
  WHERE k IN ('id', 'tenant_id', 'user_id', 'start_date', 'end_date', 'sequence', 'created_at', 'updated_at')
     OR NOT EXISTS (
       SELECT 1 FROM pg_catalog.pg_attribute a
       WHERE a.attrelid = v_table AND a.attname = k AND a.attnum > 0 AND NOT a.attisdropped
     );

  IF v_unknown IS NOT NULL THEN
    RAISE EXCEPTION 'Columns not allowed for %: %', p_table, array_to_string(v_unknown, ', ')
      USING ERRCODE = '22023';
  END IF;

  -- #127: one change of a person's records at a time, so the record checked below is the one the
  -- change closes and carries (a change committed meanwhile is read, not lost).
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_table || ':' || p_user_id::text, 0));

  -- A change starts on or after every record of the person: before one, the record it closes and
  -- carries would not be the one in force on its date (and its range would cut a later one).
  EXECUTE format(
    'SELECT EXISTS (SELECT 1 FROM public.%I r WHERE r.tenant_id = $1 AND r.user_id = $2 AND r.start_date > $3)',
    p_table
  ) INTO v_later USING p_tenant_id, p_user_id, p_start;
  IF v_later THEN
    RAISE EXCEPTION 'A record of % starts after %', p_table, p_start
      USING ERRCODE = '22023', DETAIL = 'later_record';
  END IF;

  -- #127: the record in force on p_start, as the picklist and reference triggers read it.
  EXECUTE format(
    'SELECT to_jsonb(r) FROM public.%I r
     WHERE r.tenant_id = $1 AND r.user_id = $2 AND r.start_date <= $3
     ORDER BY r.start_date DESC, r.created_at DESC
     LIMIT 1',
    p_table
  ) INTO v_in_force USING p_tenant_id, p_user_id, p_start;

  -- One question for the key as a whole; a field-scoped holder is asked field by field.
  v_all_fields := public.rbp_holds_field_over(p_tenant_id, p_actor_id, p_user_id, v_key, 'edit', NULL);

  SELECT array_agg(a.attname::text ORDER BY a.attname) INTO v_refused
  FROM pg_catalog.pg_attribute a
  WHERE a.attrelid = v_table AND a.attnum > 0 AND NOT a.attisdropped
    AND a.attname NOT IN ('id', 'tenant_id', 'user_id', 'start_date', 'end_date', 'sequence', 'created_at', 'updated_at')
    -- Written by the call, or in force with a value the new record would lose.
    AND (p_data ? a.attname::text OR (a.attname <> 'event_reason' AND (v_in_force ->> a.attname::text) IS NOT NULL))
    AND NOT (
      pg_catalog.has_column_privilege('authenticated', v_table, a.attname, 'INSERT')
      AND (a.attname = 'event_reason'
           OR v_all_fields
           OR public.rbp_holds_field_over(p_tenant_id, p_actor_id, p_user_id, v_key, 'edit', p_table || '.' || a.attname))
    );

  IF v_refused IS NOT NULL THEN
    RAISE EXCEPTION 'Not authorized to write % for this person', p_table
      USING ERRCODE = '42501', DETAIL = array_to_string(v_refused, ',');
  END IF;

  -- #127: a field the call leaves out keeps its value in force, as the app builds the record; the
  -- database does it too, so a caller whose RLS hides the record in force (an edit without the
  -- view) does not empty it. Only values checked above are carried: in force and not null.
  p_data := (pg_catalog.jsonb_strip_nulls(coalesce(v_in_force, '{}'::jsonb))
             - ARRAY['id', 'tenant_id', 'user_id', 'start_date', 'end_date', 'sequence', 'created_at', 'updated_at', 'event_reason'])
            || p_data;
  SELECT array_agg(k ORDER BY k) INTO v_columns
  FROM jsonb_object_keys(p_data) k;

  EXECUTE format(
    'UPDATE public.%I SET end_date = $1, updated_at = now()
     WHERE tenant_id = $2 AND user_id = $3 AND end_date IS NULL',
    p_table
  ) USING p_start, p_tenant_id, p_user_id;

  EXECUTE format(
    'INSERT INTO public.%1$I (tenant_id, user_id, start_date, end_date%2$s)
     SELECT $1, $2, $3, NULL%3$s FROM jsonb_populate_record(NULL::public.%1$I, $4) r
     RETURNING id',
    p_table,
    coalesce((SELECT string_agg(format(', %I', c), '') FROM unnest(v_columns) c), ''),
    coalesce((SELECT string_agg(format(', r.%I', c), '') FROM unnest(v_columns) c), '')
  ) USING p_tenant_id, p_user_id, p_start, p_data
  INTO v_new_id;

  RETURN v_new_id;
END;
$$;

-- Only the functions of this file (their owner) call it: the tenant and the actor are its arguments.
REVOKE ALL ON FUNCTION public.ec_write_effective_record(uuid, uuid, text, uuid, jsonb, date)
  FROM PUBLIC, anon, authenticated, service_role, prisma_app;

CREATE OR REPLACE FUNCTION public.insert_effective_record(
  p_table   text,
  p_user_id uuid,
  p_data    jsonb,
  p_start   date DEFAULT CURRENT_DATE
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  -- The immediate path: the session's tenant and user write. A reason with a workflow is never
  -- written here (the Data API reaches this function too): its change waits for its approval.
  IF EXISTS (
    SELECT 1 FROM public.event_reasons er
    WHERE er.tenant_id = public.requesting_tenant_id()
      AND er.code = p_data ->> 'event_reason'
      AND er.workflow_code IS NOT NULL
  ) THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'ec_pending.approval_required';
  END IF;
  RETURN public.ec_write_effective_record(
    public.requesting_tenant_id(), public.current_app_user_id(), p_table, p_user_id, p_data, p_start);
END;
$$;

-- CREATE OR REPLACE keeps the grants (prisma_app's, from S1, included); restated as the last migration left them.
REVOKE ALL ON FUNCTION public.insert_effective_record(text, uuid, jsonb, date) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.insert_effective_record(text, uuid, jsonb, date) TO authenticated;

-- The other door: the app's roles keep their table grants on the EC tables (D63's policies), so a
-- record written or changed straight through them with a reason that has a workflow is refused too,
-- and so is a change in place of a record whose reason has one: its values, or its reason dropped or
-- replaced by one without a workflow (that record was approved; a change to it waits as any other).
-- The functions above write as their owner, which this does not stop; the platform's scripts and a
-- restore (replica role: no trigger fires) neither.
-- SECURITY INVOKER: current_user is the role that writes (the owner, inside the functions above),
-- and the reason is read with that role's own grant and policy (its tenant's reasons).
CREATE FUNCTION public.ec_effective_record_approval_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
BEGIN
  IF current_user IN ('anon', 'authenticated', 'prisma_app', 'service_role')
     AND EXISTS (
       SELECT 1 FROM public.event_reasons er
       WHERE er.tenant_id = NEW.tenant_id AND er.workflow_code IS NOT NULL
         AND (er.code = NEW.event_reason OR (TG_OP = 'UPDATE' AND er.code = OLD.event_reason))
     ) THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'ec_pending.approval_required';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.ec_effective_record_approval_guard()
  FROM PUBLIC, anon, authenticated, service_role, prisma_app;

CREATE TRIGGER ec_job_information_approval_guard
  BEFORE INSERT OR UPDATE ON public.ec_job_information
  FOR EACH ROW EXECUTE FUNCTION public.ec_effective_record_approval_guard();
CREATE TRIGGER ec_compensation_approval_guard
  BEFORE INSERT OR UPDATE ON public.ec_compensation
  FOR EACH ROW EXECUTE FUNCTION public.ec_effective_record_approval_guard();
CREATE TRIGGER ec_personal_information_approval_guard
  BEFORE INSERT OR UPDATE ON public.ec_personal_information
  FOR EACH ROW EXECUTE FUNCTION public.ec_effective_record_approval_guard();

-- ─── The fingerprint of a person's records in one table ────────────────

-- Every record of the person in the table, by the columns a change can touch and the record's
-- identity and dates (updated_at and end_date included): a change, a correction or an anonymization
-- after the change was sent gives another fingerprint. A fixed list, not every column: a column a
-- later migration adds does not turn every change that waits into a conflict.
CREATE FUNCTION public.ec_record_fingerprint(p_tenant_id uuid, p_table text, p_user_id uuid)
RETURNS text
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_columns     text[];
  v_fingerprint text;
BEGIN
  v_columns := ARRAY['id', 'start_date', 'end_date', 'created_at', 'updated_at', 'event_reason'] || CASE p_table
    WHEN 'ec_job_information' THEN
      ARRAY['job_title', 'position_id', 'department_id', 'job_classification_id', 'manager_id', 'location_id']
    WHEN 'ec_compensation' THEN
      ARRAY['base_salary', 'currency', 'frequency', 'bonus_target', 'pay_group']
    WHEN 'ec_personal_information' THEN
      ARRAY['first_name', 'middle_name', 'last_name', 'date_of_birth', 'gender', 'marital_status', 'nationality',
            'national_id', 'tax_id', 'phone', 'personal_email', 'address_line1', 'address_line2', 'city', 'state',
            'postal_code', 'country', 'emergency_contact_name', 'emergency_contact_phone']
  END;
  IF p_table IS NULL OR p_table NOT IN ('ec_job_information', 'ec_compensation', 'ec_personal_information') THEN
    RAISE EXCEPTION 'Invalid table: %', p_table USING ERRCODE = '22023';
  END IF;
  EXECUTE format(
    'SELECT pg_catalog.md5(coalesce(string_agg(x.fields::text, ''|'' ORDER BY r.start_date, r.id), ''''))
     FROM public.%I r
     CROSS JOIN LATERAL (
       SELECT jsonb_object_agg(e.key, e.value) AS fields FROM jsonb_each(to_jsonb(r)) e WHERE e.key = ANY ($3)
     ) x
     WHERE r.tenant_id = $1 AND r.user_id = $2',
    p_table
  ) INTO v_fingerprint USING p_tenant_id, p_user_id, v_columns;
  RETURN v_fingerprint;
END;
$$;

REVOKE ALL ON FUNCTION public.ec_record_fingerprint(uuid, text, uuid)
  FROM PUBLIC, anon, authenticated, service_role, prisma_app;

-- ─── The changes that wait for approval ────────────────────────────────

CREATE TABLE public.ec_pending_changes (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  -- The EC table it changes, which is also the request's object type (workflow_object_types).
  object_type         text NOT NULL
    CONSTRAINT ec_pending_changes_object_type_check
    CHECK (object_type IN ('ec_job_information', 'ec_compensation', 'ec_personal_information')),
  subject_user_id     uuid NOT NULL,
  initiator_user_id   uuid NOT NULL,
  workflow_request_id uuid NOT NULL,
  start_date          date NOT NULL,
  -- The fields the change sets (null clears one) and its event_reason; the rest is inherited on apply.
  data                jsonb NOT NULL
    CONSTRAINT ec_pending_changes_data_object CHECK (jsonb_typeof(data) = 'object'),
  fingerprint         text NOT NULL
    CONSTRAINT ec_pending_changes_fingerprint_md5 CHECK (fingerprint ~ '^[0-9a-f]{32}$'),
  status              text NOT NULL DEFAULT 'pending'
    CONSTRAINT ec_pending_changes_status_check
    CHECK (status IN ('pending', 'applied', 'not_applied', 'rejected', 'cancelled')),
  outcome_reason      text
    CONSTRAINT ec_pending_changes_outcome_reason_check
    CHECK (outcome_reason IN (
      'conflict', 'subject_unavailable', 'initiator_unavailable', 'not_authorized', 'fields_not_permitted', 'field_required',
      'reason_not_valid', 'code_not_offered', 'reference_not_valid', 'later_record', 'invalid')),
  -- The refusal's DETAIL (the columns or field codes it names), bounded.
  outcome_detail      text
    CONSTRAINT ec_pending_changes_outcome_detail_length CHECK (char_length(outcome_detail) <= 1000),
  applied_record_id   uuid,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  decided_at          timestamptz,
  CONSTRAINT ec_pending_changes_tenant_id_id_key UNIQUE (tenant_id, id),
  CONSTRAINT ec_pending_changes_one_per_request_key UNIQUE (tenant_id, workflow_request_id),
  CONSTRAINT ec_pending_changes_subject_fkey FOREIGN KEY (tenant_id, subject_user_id)
    REFERENCES public.users (tenant_id, id),
  CONSTRAINT ec_pending_changes_initiator_fkey FOREIGN KEY (tenant_id, initiator_user_id)
    REFERENCES public.users (tenant_id, id),
  CONSTRAINT ec_pending_changes_request_fkey FOREIGN KEY (tenant_id, workflow_request_id)
    REFERENCES public.workflow_requests (tenant_id, id),
  CONSTRAINT ec_pending_changes_outcome_only_not_applied CHECK ((status = 'not_applied') = (outcome_reason IS NOT NULL)),
  CONSTRAINT ec_pending_changes_detail_only_not_applied CHECK (outcome_detail IS NULL OR status = 'not_applied'),
  CONSTRAINT ec_pending_changes_record_only_applied CHECK ((status = 'applied') = (applied_record_id IS NOT NULL)),
  CONSTRAINT ec_pending_changes_decided_when_closed CHECK ((status = 'pending') = (decided_at IS NULL))
);

-- The employee file's question: the open changes of a person.
-- Each composite foreign key has its index (D25's advisors): the person's (the employee file's blocks)
-- and the initiator's; the request's is the unique key above.
CREATE INDEX ec_pending_changes_subject_idx
  ON public.ec_pending_changes (tenant_id, subject_user_id);
CREATE INDEX ec_pending_changes_initiator_idx
  ON public.ec_pending_changes (tenant_id, initiator_user_id);

CREATE TRIGGER ec_pending_changes_set_updated_at
  BEFORE UPDATE ON public.ec_pending_changes
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

ALTER TABLE public.ec_pending_changes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ec_pending_changes FORCE ROW LEVEL SECURITY;

REVOKE ALL ON public.ec_pending_changes FROM PUBLIC, anon, authenticated, service_role, prisma_app;
-- Not the values (data) nor the fingerprint: those only reach a participant, through ec_pending_change_values().
-- service_role reads the same columns of every tenant, as on every tenant table (the platform's server
-- key, never in the client); no role of the app writes a column.
GRANT SELECT (
  id, tenant_id, object_type, subject_user_id, initiator_user_id, workflow_request_id, start_date,
  status, outcome_reason, outcome_detail, applied_record_id, created_at, updated_at, decided_at
) ON public.ec_pending_changes TO prisma_app, service_role;

-- The request's participants (initiator, approvers, contributors: D59, not a CC) read their changes,
-- open or closed. Whoever may read the block the change is about (D47's read keys of that table)
-- reads the open ones, never their values; the person does not, unless they sent it (D59: the
-- subject does not read a request about them).
CREATE POLICY ec_pending_changes_select ON public.ec_pending_changes
  FOR SELECT TO prisma_app
  USING (
    tenant_id = (SELECT public.requesting_tenant_id())
    AND (
      workflow_request_id IN (SELECT public.workflow_my_request_ids(false))
      OR (
        status = 'pending'
        AND subject_user_id <> (SELECT public.current_app_user_id())
        AND (
          (object_type = 'ec_compensation'
           AND subject_user_id IN (SELECT public.rbp_visible_user_ids('ec.view_compensation')))
          OR (object_type IN ('ec_job_information', 'ec_personal_information')
              AND (subject_user_id IN (SELECT public.rbp_visible_user_ids('ec.view_team_profiles'))
                   OR subject_user_id IN (SELECT public.rbp_visible_user_ids('ec.manage_employees'))))
        )
      )
    )
  );

-- Written only by the functions below (their owner): no role the policies answer to inserts,
-- updates or deletes, whatever its grants; a change is closed, never removed.
CREATE POLICY ec_pending_changes_no_insert ON public.ec_pending_changes
  AS RESTRICTIVE FOR INSERT
  WITH CHECK (false);

CREATE POLICY ec_pending_changes_no_update ON public.ec_pending_changes
  AS RESTRICTIVE FOR UPDATE
  USING (false);

CREATE POLICY ec_pending_changes_no_delete ON public.ec_pending_changes
  AS RESTRICTIVE FOR DELETE
  USING (false);

-- Whether a person may read the block a change is about: D47's read keys of its table, as the
-- policies of the EC tables and the policy above ask them, for a given reader.
CREATE FUNCTION public.ec_pending_block_readable(p_tenant_id uuid, p_reader_id uuid, p_subject_id uuid, p_object_type text)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT CASE p_object_type
    WHEN 'ec_compensation' THEN
      p_subject_id IN (SELECT public.rbp_user_ids(p_tenant_id, p_reader_id, 'ec.view_compensation', 'view'))
    ELSE
      p_subject_id IN (SELECT public.rbp_user_ids(p_tenant_id, p_reader_id, 'ec.view_team_profiles', 'view'))
      OR p_subject_id IN (SELECT public.rbp_user_ids(p_tenant_id, p_reader_id, 'ec.manage_employees', 'view'))
  END;
$$;

REVOKE ALL ON FUNCTION public.ec_pending_block_readable(uuid, uuid, uuid, text)
  FROM PUBLIC, anon, authenticated, service_role, prisma_app;

-- ─── The employee file's «Pendiente de aprobación» ─────────────────────

-- The person's changes that wait (one per block at most: one open request per person and table),
-- for whoever the policy above lets read them: the block and the start date, and the request only
-- to its participants. Only a change whose request is still open: a restore of an export taken
-- while a request closed cannot leave a block marked for good.
CREATE FUNCTION public.ec_pending_blocks(p_subject_id uuid)
RETURNS TABLE (object_type text, start_date date, workflow_request_id uuid)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT c.object_type, c.start_date,
         CASE WHEN c.workflow_request_id IN (SELECT public.workflow_my_request_ids(false)) THEN c.workflow_request_id END
  FROM public.ec_pending_changes c
  JOIN public.workflow_requests r ON r.tenant_id = c.tenant_id AND r.id = c.workflow_request_id
  WHERE c.tenant_id = (SELECT public.requesting_tenant_id())
    AND c.subject_user_id = p_subject_id
    AND c.status = 'pending'
    AND r.status IN ('pending', 'sent_back')
    AND (
      c.workflow_request_id IN (SELECT public.workflow_my_request_ids(false))
      OR (c.subject_user_id <> (SELECT public.current_app_user_id())
          AND public.ec_pending_block_readable(c.tenant_id, (SELECT public.current_app_user_id()), c.subject_user_id, c.object_type))
    )
  ORDER BY c.object_type;
$$;

REVOKE ALL ON FUNCTION public.ec_pending_blocks(uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.ec_pending_blocks(uuid) TO prisma_app;

-- ─── The proposed values, for the request's participants ───────────────

CREATE FUNCTION public.ec_pending_change_values(p_request_id uuid)
RETURNS TABLE (
  object_type    text,
  start_date     date,
  data           jsonb,
  labels         jsonb,
  status         text,
  outcome_reason text,
  outcome_detail text
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  -- The initiator, the approvers and the contributors (D59: a CC never sees the request's log).
  -- labels: the names of the records the change points to, by column, for the same readers as the
  -- values (compared as text: a value never becomes a cast error).
  SELECT c.object_type, c.start_date, c.data,
         jsonb_strip_nulls(jsonb_build_object(
           'position_id', (SELECT p.title || ' (' || p.position_code || ')' FROM public.positions p
                           WHERE p.tenant_id = c.tenant_id AND p.id::text = c.data ->> 'position_id'),
           'department_id', (SELECT d.name FROM public.departments d
                             WHERE d.tenant_id = c.tenant_id AND d.id::text = c.data ->> 'department_id'),
           'job_classification_id', (SELECT j.title FROM public.job_classifications j
                                     WHERE j.tenant_id = c.tenant_id AND j.id::text = c.data ->> 'job_classification_id'),
           'location_id', (SELECT l.name FROM public.locations l
                           WHERE l.tenant_id = c.tenant_id AND l.id::text = c.data ->> 'location_id'),
           'manager_id', (SELECT u.first_name || ' ' || u.last_name FROM public.users u
                          WHERE u.tenant_id = c.tenant_id AND u.id::text = c.data ->> 'manager_id')
         )),
         c.status, c.outcome_reason, c.outcome_detail
  FROM public.ec_pending_changes c
  WHERE c.tenant_id = (SELECT public.requesting_tenant_id())
    AND c.workflow_request_id = p_request_id
    AND p_request_id IN (SELECT public.workflow_my_request_ids(false));
$$;

REVOKE ALL ON FUNCTION public.ec_pending_change_values(uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.ec_pending_change_values(uuid) TO prisma_app;

-- ─── Sending a change that waits for approval ──────────────────────────

CREATE FUNCTION public.ec_pending_change_submit(
  p_table   text,
  p_user_id uuid,
  p_data    jsonb,
  p_start   date
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant    uuid;
  v_actor     uuid;
  v_reason    text;
  v_workflow  text;
  v_type      text;
  v_in_force  jsonb;
  v_changes   jsonb;
  v_id        uuid := gen_random_uuid();
  v_request   uuid;
  v_state     text;
  v_message   text;
  v_detail    text;
  v_hint      text;
BEGIN
  SELECT s.tenant_id, s.actor_id INTO v_tenant, v_actor FROM public.workflow_session() s;
  -- D63 (G4): an EC write asks AAL2, here in the database too.
  IF NOT public.requesting_aal2() THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'ec_pending.aal2_required';
  END IF;
  IF p_table NOT IN ('ec_job_information', 'ec_compensation', 'ec_personal_information') THEN
    RAISE EXCEPTION 'Invalid table: %', p_table USING ERRCODE = '22023';
  END IF;
  p_data := coalesce(p_data, '{}'::jsonb);
  IF pg_catalog.jsonb_typeof(p_data) <> 'object' THEN
    RAISE EXCEPTION 'The change is not an object' USING ERRCODE = '22023';
  END IF;

  -- The reason's workflow, read here: the caller does not name it.
  v_reason := p_data ->> 'event_reason';
  SELECT er.workflow_code INTO v_workflow
  FROM public.event_reasons er
  WHERE er.tenant_id = v_tenant AND er.code = v_reason;
  IF v_workflow IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'ec_pending.no_workflow';
  END IF;
  -- PR 5f's observation: a reason may name a workflow of another object; such a change is refused.
  SELECT d.object_type INTO v_type
  FROM public.workflow_definitions d
  WHERE d.tenant_id = v_tenant AND d.published_code = v_workflow AND d.deleted_at IS NULL;
  IF v_type IS DISTINCT FROM p_table THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'ec_pending.workflow_mismatch';
  END IF;

  -- The locks, in the order the final approval takes them: the person's open request in this table
  -- (workflow_approve holds it while the change is applied below), then the person and table. The
  -- other order could deadlock a submit with the approval of the request it would wait behind.
  PERFORM 1 FROM public.workflow_requests r
  WHERE r.tenant_id = v_tenant AND r.subject_user_id = p_user_id AND r.object_type = p_table
    AND r.status IN ('pending', 'sent_back')
  FOR UPDATE;
  -- Taken before the check, not after: the rolled-back write releases only its own hold, so the
  -- record checked is the record fingerprinted below.
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_table || ':' || p_user_id::text, 0));

  -- The first check: the write itself, rolled back. Its refusals come back with what the immediate
  -- path's come back with; anything else (a sentinel aside) is raised as it is.
  BEGIN
    PERFORM public.ec_write_effective_record(v_tenant, v_actor, p_table, p_user_id, p_data, p_start);
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'ec_pending.dry_run';
  EXCEPTION
    WHEN insufficient_privilege OR invalid_parameter_value OR check_violation THEN
      GET STACKED DIAGNOSTICS
        v_state = RETURNED_SQLSTATE, v_message = MESSAGE_TEXT, v_detail = PG_EXCEPTION_DETAIL, v_hint = PG_EXCEPTION_HINT;
      RETURN jsonb_build_object('refused', jsonb_build_object(
        'code', v_state, 'message', v_message, 'details', nullif(v_detail, ''), 'hint', nullif(v_hint, '')));
    WHEN raise_exception THEN
      GET STACKED DIAGNOSTICS v_message = MESSAGE_TEXT;
      IF v_message <> 'ec_pending.dry_run' THEN
        RAISE;
      END IF;
  END;

  EXECUTE format(
    'SELECT to_jsonb(r) FROM public.%I r
     WHERE r.tenant_id = $1 AND r.user_id = $2 AND r.start_date <= $3
     ORDER BY r.start_date DESC, r.created_at DESC
     LIMIT 1',
    p_table
  ) INTO v_in_force USING v_tenant, p_user_id, p_start;
  -- Only what the change changes (and its reason): what it leaves equal is inherited on apply.
  SELECT coalesce(jsonb_object_agg(e.key, e.value), '{}'::jsonb) INTO v_changes
  FROM jsonb_each(p_data) e
  WHERE e.key = 'event_reason' OR (v_in_force -> e.key) IS DISTINCT FROM e.value;

  -- workflow.already_open (one open request per person and table), workflow.no_assignee (the
  -- initiator is never an approver) and the engine's other refusals are raised as they are.
  v_request := public.workflow_start(v_workflow, v_id, p_user_id, NULL);

  INSERT INTO public.ec_pending_changes (
    id, tenant_id, object_type, subject_user_id, initiator_user_id, workflow_request_id, start_date, data, fingerprint
  ) VALUES (
    v_id, v_tenant, p_table, p_user_id, v_actor, v_request, p_start, v_changes,
    public.ec_record_fingerprint(v_tenant, p_table, p_user_id)
  );

  -- The fields it changes, never their values: the log keeps no proposed value. Only the change
  -- keeps them, where an anonymization (D10) empties them.
  PERFORM public.write_audit_log(
    v_tenant, v_actor, 'EC_PENDING_CHANGE_SUBMITTED', p_table, v_id::text,
    jsonb_build_object(
      'userId', p_user_id, 'startDate', p_start, 'requestId', v_request, 'eventReason', v_reason,
      'fields', (SELECT coalesce(jsonb_agg(k ORDER BY k), '[]'::jsonb)
                 FROM jsonb_object_keys(v_changes) k WHERE k <> 'event_reason')));

  RETURN jsonb_build_object('request_id', v_request, 'pending_id', v_id);
END;
$$;

REVOKE ALL ON FUNCTION public.ec_pending_change_submit(text, uuid, jsonb, date) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.ec_pending_change_submit(text, uuid, jsonb, date) TO prisma_app;

-- ─── Closing the change with its request ───────────────────────────────

CREATE FUNCTION public.ec_pending_change_settle()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_change  public.ec_pending_changes;
  v_outcome text;
  v_detail  text;
  v_new_id  uuid;
  v_state   text;
  v_message text;
  v_hint    text;
BEGIN
  SELECT c.* INTO v_change
  FROM public.ec_pending_changes c
  WHERE c.tenant_id = NEW.tenant_id AND c.workflow_request_id = NEW.id AND c.status = 'pending'
  FOR UPDATE;
  -- A request started without a change of its own (D59's tests and e2e) closes as before.
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  IF NEW.status IN ('rejected', 'cancelled') THEN
    UPDATE public.ec_pending_changes c SET status = NEW.status::text, decided_at = now()
    WHERE c.tenant_id = v_change.tenant_id AND c.id = v_change.id;
    PERFORM public.write_audit_log(
      NEW.tenant_id, public.current_app_user_id(),
      CASE NEW.status WHEN 'rejected' THEN 'EC_PENDING_CHANGE_REJECTED' ELSE 'EC_PENDING_CHANGE_CANCELLED' END,
      v_change.object_type, v_change.id::text,
      jsonb_build_object('userId', v_change.subject_user_id, 'requestId', NEW.id));
    RETURN NULL;
  END IF;

  -- approved: workflow_approve sets it only when the last step is approved, in this transaction.
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(v_change.object_type || ':' || v_change.subject_user_id::text, 0));

  IF NOT EXISTS (
    SELECT 1 FROM public.users u
    WHERE u.tenant_id = v_change.tenant_id AND u.id = v_change.subject_user_id
      AND u.deleted_at IS NULL AND NOT u.is_anonymized
  ) THEN
    v_outcome := 'subject_unavailable';
  ELSIF public.ec_record_fingerprint(v_change.tenant_id, v_change.object_type, v_change.subject_user_id)
        <> v_change.fingerprint THEN
    -- The person's records changed since the change was sent: the later change stays.
    v_outcome := 'conflict';
  ELSIF NOT EXISTS (
    SELECT 1 FROM public.users u
    WHERE u.tenant_id = v_change.tenant_id AND u.id = v_change.initiator_user_id
      AND u.status IN ('ACTIVE', 'ON_LEAVE') AND u.deleted_at IS NULL AND NOT u.is_anonymized
  ) THEN
    -- The change is written with its initiator's permissions: an initiator who left (inactive,
    -- terminated, deleted or anonymized) has none to lend. On leave still counts as here.
    v_outcome := 'initiator_unavailable';
  ELSE
    -- The second check: the write, for the initiator, against the configuration published now.
    BEGIN
      v_new_id := public.ec_write_effective_record(
        v_change.tenant_id, v_change.initiator_user_id, v_change.object_type,
        v_change.subject_user_id, v_change.data, v_change.start_date);
    EXCEPTION
      -- The write's own refusals (42501, 22023, 23514), and any other error of the data
      -- (class 22) or of a constraint (class 23) the records or the configuration raise now:
      -- the approval still closes, and the change keeps its reason. Anything else (a fault of
      -- the code, a lock or a serialization failure) is raised and the approval is undone.
      WHEN insufficient_privilege OR data_exception OR integrity_constraint_violation THEN
        GET STACKED DIAGNOSTICS
          v_state = RETURNED_SQLSTATE, v_message = MESSAGE_TEXT, v_detail = PG_EXCEPTION_DETAIL, v_hint = PG_EXCEPTION_HINT;
        v_detail := nullif(v_detail, '');
        v_outcome := CASE
          WHEN v_state = '42501' AND v_detail IS NOT NULL THEN 'fields_not_permitted'
          WHEN v_state = '42501' THEN 'not_authorized'
          WHEN v_message = 'mdf.field_required' THEN 'field_required'
          WHEN v_message = 'ec.event_not_allowed' THEN 'reason_not_valid'
          WHEN v_message = 'mdf.reference_not_valid' AND v_hint = 'event_reason' THEN 'reason_not_valid'
          WHEN v_message = 'mdf.reference_not_valid' THEN 'reference_not_valid'
          WHEN v_message = 'picklist.code_not_offered' THEN 'code_not_offered'
          WHEN v_state = '22023' AND v_detail = 'later_record' THEN 'later_record'
          ELSE 'invalid'
        END;
        -- Only the columns or field codes a refusal names are kept, never a value.
        IF v_outcome NOT IN ('fields_not_permitted', 'field_required', 'reference_not_valid', 'code_not_offered') THEN
          v_detail := NULL;
        END IF;
    END;
  END IF;

  IF v_outcome IS NULL THEN
    UPDATE public.ec_pending_changes c
    SET status = 'applied', applied_record_id = v_new_id, decided_at = now()
    WHERE c.tenant_id = v_change.tenant_id AND c.id = v_change.id;
    PERFORM public.write_audit_log(
      NEW.tenant_id, public.current_app_user_id(), 'EC_PENDING_CHANGE_APPLIED', v_change.object_type, v_change.id::text,
      jsonb_build_object('userId', v_change.subject_user_id, 'requestId', NEW.id, 'recordId', v_new_id,
                         'initiatorId', v_change.initiator_user_id));
  ELSE
    UPDATE public.ec_pending_changes c
    SET status = 'not_applied', outcome_reason = v_outcome, outcome_detail = left(v_detail, 1000), decided_at = now()
    WHERE c.tenant_id = v_change.tenant_id AND c.id = v_change.id;
    PERFORM public.write_audit_log(
      NEW.tenant_id, public.current_app_user_id(),
      CASE v_outcome WHEN 'conflict' THEN 'EC_PENDING_CHANGE_CONFLICT' ELSE 'EC_PENDING_CHANGE_NOT_APPLIED' END,
      v_change.object_type, v_change.id::text,
      -- The SQLSTATE of a write that raised, never its message (it may carry a value).
      jsonb_build_object('userId', v_change.subject_user_id, 'requestId', NEW.id, 'reason', v_outcome)
      || CASE WHEN v_state IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('sqlstate', v_state) END);
  END IF;
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.ec_pending_change_settle() FROM PUBLIC, anon, authenticated, service_role, prisma_app;

-- In the transaction of the action that closes the request (workflow_approve's last step,
-- workflow_reject, workflow_cancel), after its UPDATE.
CREATE TRIGGER workflow_requests_ec_pending_settle
  AFTER UPDATE OF status ON public.workflow_requests
  FOR EACH ROW
  WHEN (OLD.status IN ('pending', 'sent_back') AND NEW.status IN ('approved', 'rejected', 'cancelled'))
  EXECUTE FUNCTION public.ec_pending_change_settle();

-- ─── Delegates (D59: «limiting delegates to people who may read the subject's change») ──

-- An approver who delegates a step of a request with a change that waits hands its values over: the
-- delegate must be able to read the block it changes (D47's read keys over the person), as its
-- approvers were chosen to. A reassignment by the administrator (PR 5f) is not limited here.
CREATE FUNCTION public.ec_pending_changes_delegate_check()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_change public.ec_pending_changes;
BEGIN
  SELECT c.* INTO v_change
  FROM public.ec_pending_changes c
  WHERE c.tenant_id = NEW.tenant_id AND c.workflow_request_id = NEW.request_id AND c.status = 'pending';
  IF FOUND
     AND NOT public.ec_pending_block_readable(NEW.tenant_id, NEW.user_id, v_change.subject_user_id, v_change.object_type) THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'workflow.invalid_delegate';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.ec_pending_changes_delegate_check()
  FROM PUBLIC, anon, authenticated, service_role, prisma_app;

CREATE TRIGGER workflow_request_assignees_ec_pending_delegate
  BEFORE INSERT ON public.workflow_request_assignees
  FOR EACH ROW
  WHEN (NEW.delegated_from_user_id IS NOT NULL)
  EXECUTE FUNCTION public.ec_pending_changes_delegate_check();

-- ─── ARCO (D10) ────────────────────────────────────────────────────────

CREATE FUNCTION public.ec_pending_changes_anonymize()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  -- The person's proposed values go; the change, its request and its outcome stay.
  UPDATE public.ec_pending_changes c SET data = '{}'::jsonb
  WHERE c.tenant_id = NEW.tenant_id AND c.subject_user_id = NEW.id AND c.data <> '{}'::jsonb;
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.ec_pending_changes_anonymize() FROM PUBLIC, anon, authenticated, service_role, prisma_app;

CREATE TRIGGER users_ec_pending_changes_anonymize
  AFTER UPDATE OF is_anonymized ON public.users
  FOR EACH ROW
  WHEN (NEW.is_anonymized AND NOT OLD.is_anonymized)
  EXECUTE FUNCTION public.ec_pending_changes_anonymize();

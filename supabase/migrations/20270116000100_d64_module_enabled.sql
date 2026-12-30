-- D64 (Phase 11, PR 3d): module_enabled(tenant, module), the one answer to
-- «is this module on?», and nothing unknown counts as on.
--
--   1. module_enabled(): the module's effective value (tenants.is_*_active,
--      which tenant_modules_effective computes and a trigger writes), false for
--      another tenant than the session's.
--   2. rbp_module_active(): each permission key prefix belongs to a module or
--      to the platform, named here; any other prefix answers false (before
--      this migration it answered true).
--   3. tenant_module_flags(): the twelve values in one read of the row, by the
--      same rule as module_enabled().
--   4. workflow_object_type_active() and notification_outbox_claim(): the
--      module of a type is the one in workflow_object_types (D66, NOT NULL);
--      a type outside the list answers false (before, true). The two lists of
--      requests that ask it, workflow_my_request_ids() and
--      workflow_stalled_requests(), ask once for each type.
--
-- Same signatures and privileges as before (CREATE OR REPLACE keeps the ACL).
-- D66 let a workflow created before the closed list keep working with its own
-- type. With point 4 it would be frozen, so this migration changes nothing where one
-- exists: it stops first and names the type, for its module to be decided and
-- the type added to the list by a migration that runs before this one (the
-- user's decision of 2026-12-30).

-- ─── 0. Stop where a stored type is outside the list ────────────────────────
DO $$
DECLARE
  v_types text;
BEGIN
  SELECT string_agg(format('%s (%s tenants)', s.object_type, s.tenants), ', ' ORDER BY s.object_type) INTO v_types
  FROM (
    SELECT u.object_type, count(DISTINCT u.tenant_id) AS tenants
    FROM (
      SELECT d.object_type, d.tenant_id FROM public.workflow_definitions d WHERE d.deleted_at IS NULL
      UNION ALL
      SELECT r.object_type, r.tenant_id FROM public.workflow_requests r
    ) u
    WHERE NOT EXISTS (SELECT 1 FROM public.workflow_object_types o WHERE o.object_type = u.object_type)
    GROUP BY u.object_type
  ) s;
  IF v_types IS NOT NULL THEN
    RAISE EXCEPTION 'workflow object types outside workflow_object_types: %', v_types
      USING HINT = 'Decide the module of each type and add it to the list before this migration.';
  END IF;
END;
$$;

-- ─── 1. module_enabled ──────────────────────────────────────────────────────
CREATE FUNCTION public.module_enabled(p_tenant_id uuid, p_module public.tenant_module)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT CASE
    WHEN nullif(current_setting('request.jwt.claims', true), '') IS NULL
      OR nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'tenant_id' = p_tenant_id::text
    THEN coalesce((
      SELECT CASE p_module
        WHEN 'ec' THEN t.is_ec_active
        WHEN 'pmgm' THEN t.is_pmgm_active
        WHEN 'sdm' THEN t.is_sdm_active
        WHEN 'rcm' THEN t.is_rcm_active
        WHEN 'lms' THEN t.is_lms_active
        WHEN 'onb' THEN t.is_onb_active
        WHEN 'comp' THEN t.is_comp_active
        WHEN 'wfa' THEN t.is_wfa_active
        WHEN 'wfp' THEN t.is_wfp_active
        WHEN 'tme' THEN t.is_tme_active
        WHEN 'tih' THEN t.is_tih_active
        WHEN 'pos_mgmt' THEN t.is_pos_mgmt_active
      END
      FROM public.tenants t
      WHERE t.id = p_tenant_id
    ), false)
    ELSE false
  END;
$$;

COMMENT ON FUNCTION public.module_enabled(uuid, public.tenant_module) IS
  'D64 (PR 3d): whether the module is on in the tenant. With a session, only for the session''s tenant (a session without a tenant, MFA pending, gets false). Without one (the web server''s own reads, the worker, migrations) it answers for the tenant it receives: the app passes the tenant of the verified token, never one from the request. An unknown tenant, a NULL or a module without a column here is false.';

REVOKE ALL ON FUNCTION public.module_enabled(uuid, public.tenant_module) FROM PUBLIC, anon, authenticated, service_role, prisma_app;
GRANT EXECUTE ON FUNCTION public.module_enabled(uuid, public.tenant_module) TO prisma_app;

-- ─── 2. The module of a permission key ──────────────────────────────────────
-- It reads the tenant's row itself, with module_enabled()'s rule: a SECURITY
-- DEFINER function is never inlined, and an SQL one called inside another is
-- planned again on each call (about 70 µs; the row read is about 6). The same
-- for tenant_module_flags(). The check at the end of this migration and
-- module-enabled.test.ts compare the three.
CREATE OR REPLACE FUNCTION public.rbp_module_active(p_tenant_id uuid, p_permission_key text)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT coalesce((
    SELECT CASE
      -- The platform's keys: no module turns them off (PLATFORM_PREFIXES in can.ts).
      WHEN split_part(p_permission_key, '.', 1) IN ('admin', 'admin_center', 'arco') THEN true
      WHEN nullif(current_setting('request.jwt.claims', true), '') IS NULL
        OR nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'tenant_id' = p_tenant_id::text
      THEN CASE split_part(p_permission_key, '.', 1)
        WHEN 'ec' THEN t.is_ec_active
        WHEN 'pmgm' THEN t.is_pmgm_active
        WHEN 'sdm' THEN t.is_sdm_active
        WHEN 'rcm' THEN t.is_rcm_active
        WHEN 'lms' THEN t.is_lms_active
        WHEN 'onb' THEN t.is_onb_active
        WHEN 'comp' THEN t.is_comp_active
        WHEN 'wfa' THEN t.is_wfa_active
        WHEN 'wfp' THEN t.is_wfp_active
        WHEN 'tme' THEN t.is_tme_active
        WHEN 'tih' THEN t.is_tih_active
        WHEN 'pos_mgmt' THEN t.is_pos_mgmt_active
        ELSE false
      END
      ELSE false
    END
    FROM public.tenants t
    WHERE t.id = p_tenant_id
  ), false);
$$;

-- ─── 3. The twelve values ───────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.tenant_module_flags(p_tenant_id uuid)
RETURNS TABLE (
  is_ec_active boolean,
  is_pmgm_active boolean,
  is_sdm_active boolean,
  is_rcm_active boolean,
  is_lms_active boolean,
  is_onb_active boolean,
  is_comp_active boolean,
  is_wfa_active boolean,
  is_wfp_active boolean,
  is_tme_active boolean,
  is_tih_active boolean,
  is_pos_mgmt_active boolean
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT s.own AND t.is_ec_active, s.own AND t.is_pmgm_active, s.own AND t.is_sdm_active,
         s.own AND t.is_rcm_active, s.own AND t.is_lms_active, s.own AND t.is_onb_active,
         s.own AND t.is_comp_active, s.own AND t.is_wfa_active, s.own AND t.is_wfp_active,
         s.own AND t.is_tme_active, s.own AND t.is_tih_active, s.own AND t.is_pos_mgmt_active
  FROM public.tenants t
  CROSS JOIN (
    -- OFFSET 0: read once, not once for each column.
    SELECT coalesce(
      nullif(current_setting('request.jwt.claims', true), '') IS NULL
      OR nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'tenant_id' = p_tenant_id::text, false) AS own
    OFFSET 0
  ) s
  WHERE t.id = p_tenant_id;
$$;

-- ─── 4. The module of a workflow object type ────────────────────────────────
CREATE OR REPLACE FUNCTION public.workflow_object_type_active(p_tenant_id uuid, p_object_type text)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT coalesce((
    SELECT public.module_enabled(p_tenant_id, o.module)
    FROM public.workflow_object_types o
    WHERE o.object_type = p_object_type
  ), false);
$$;

COMMENT ON TABLE public.workflow_object_types IS
  'D66 (PR 5f), D64 (PR 3d): the closed list of object types that can start a workflow, with the module each belongs to. A type that is not here is not active: its workflow does not start and its requests stay frozen.';
COMMENT ON TABLE public.workflow_object_type_modules IS
  'D64 (PR 3c): the types of a module that can be turned off. Since PR 3d no function reads it: a type''s module is the one in workflow_object_types.';

-- Every type has a module now, so both lists ask once for each type and not once
-- for each request of the person's history: in an ARRAY, which runs once, as an
-- IN would be a join that can ask again for each row. Nothing else of their bodies changes.
CREATE OR REPLACE FUNCTION public.workflow_my_request_ids(p_include_cc boolean)
 RETURNS SETOF uuid
 LANGUAGE sql
 STABLE SECURITY DEFINER ROWS 50
 SET search_path TO ''
AS $function$
  SELECT r.id FROM public.workflow_requests r
  WHERE r.tenant_id = (SELECT public.requesting_tenant_id())
    AND r.initiator_user_id = (SELECT public.current_app_user_id())
    AND r.object_type = ANY (ARRAY(
      SELECT t.object_type FROM public.workflow_object_types t
      WHERE public.workflow_object_type_active((SELECT public.requesting_tenant_id()), t.object_type)))
  UNION
  SELECT a.request_id FROM public.workflow_request_assignees a
  JOIN public.workflow_requests r ON r.tenant_id = a.tenant_id AND r.id = a.request_id
  WHERE a.tenant_id = (SELECT public.requesting_tenant_id())
    AND a.user_id = (SELECT public.current_app_user_id())
    AND (p_include_cc OR a.kind <> 'cc')
    AND r.object_type = ANY (ARRAY(
      SELECT t.object_type FROM public.workflow_object_types t
      WHERE public.workflow_object_type_active((SELECT public.requesting_tenant_id()), t.object_type)));
$function$;

CREATE OR REPLACE FUNCTION public.workflow_stalled_requests()
 RETURNS TABLE(request_id uuid, workflow_code text, workflow_name text, object_type text, subject_name text, initiator_name text, step_number integer, waiting_since timestamp with time zone, approvers text[])
 LANGUAGE sql
 STABLE SECURITY DEFINER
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
    AND r.object_type = ANY (ARRAY(
      SELECT t.object_type FROM public.workflow_object_types t
      WHERE public.workflow_object_type_active((SELECT public.requesting_tenant_id()), t.object_type)))
    AND NOT EXISTS (
      SELECT 1 FROM public.workflow_request_assignees a
      WHERE a.tenant_id = r.tenant_id AND a.request_id = r.id AND a.step_position = r.current_step_position
        AND a.released_at IS NULL AND a.kind = 'approver'
        AND public.workflow_user_can_act(a.tenant_id, a.user_id))
  ORDER BY 8, 1;
$function$;

-- The body is that of 20261210000200 with the type's module from the list. A
-- notice without a request is not frozen; one of a request whose type is off
-- or not listed is. EC is never off, so its license row does not move a notice's day.
CREATE OR REPLACE FUNCTION public.notification_outbox_claim(p_limit integer)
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
    LEFT JOIN public.workflow_object_types ot ON ot.object_type = r.object_type
    LEFT JOIN public.tenant_modules tm ON tm.tenant_id = o.tenant_id AND tm.module = ot.module AND ot.module <> 'ec'
    WHERE o.status = 'pending'
      AND greatest(o.created_at, tm.updated_at) < now() - interval '1 day'
      AND (r.id IS NULL OR public.module_enabled(o.tenant_id, ot.module))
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
    LEFT JOIN public.workflow_object_types ot ON ot.object_type = r.object_type
    LEFT JOIN public.tenant_modules tm ON tm.tenant_id = o.tenant_id AND tm.module = ot.module AND ot.module <> 'ec'
    WHERE o.status = 'pending'
      AND greatest(o.created_at, tm.updated_at) >= now() - interval '1 day'
      AND (o.relayed_at IS NULL OR o.relayed_at < now() - interval '15 minutes')
      AND (r.id IS NULL OR public.module_enabled(o.tenant_id, ot.module))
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

-- ─── 5. Checks ──────────────────────────────────────────────────────────────
DO $$
DECLARE
  v_fn   oid := 'public.module_enabled(uuid, public.tenant_module)'::regprocedure;
  v_role text;
  v_bad  text;
BEGIN
  FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    IF has_function_privilege(v_role, v_fn, 'EXECUTE') THEN
      RAISE EXCEPTION 'module_enabled: % must not execute it', v_role;
    END IF;
  END LOOP;
  IF NOT has_function_privilege('prisma_app', v_fn, 'EXECUTE') THEN
    RAISE EXCEPTION 'module_enabled: prisma_app must execute it';
  END IF;
  IF (SELECT p.proowner FROM pg_proc p WHERE p.oid = v_fn) <> 'postgres'::regrole THEN
    RAISE EXCEPTION 'module_enabled: its owner must be postgres';
  END IF;
  -- Every stored key answers for the module its catalog row names, or for the platform.
  SELECT string_agg(DISTINCT c.key, ', ') INTO v_bad
  FROM public.rbp_permission_catalog c
  WHERE split_part(c.key, '.', 1) <> c.module
    AND NOT (c.module = 'platform' AND split_part(c.key, '.', 1) IN ('admin', 'admin_center', 'arco'));
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'permission keys without a module or the platform: %', v_bad;
  END IF;
  -- No module changes its value with this migration.
  SELECT string_agg(DISTINCT m.module::text, ', ') INTO v_bad
  FROM public.tenants t
  CROSS JOIN unnest(enum_range(NULL::public.tenant_module)) AS m(module)
  WHERE public.module_enabled(t.id, m.module)
        IS DISTINCT FROM coalesce((to_jsonb(t) ->> format('is_%s_active', m.module))::boolean, false);
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'module_enabled does not match tenants for: %', v_bad;
  END IF;
  -- The two that read the row themselves answer as module_enabled().
  SELECT string_agg(DISTINCT m.module::text, ', ') INTO v_bad
  FROM public.tenants t
  CROSS JOIN LATERAL public.tenant_module_flags(t.id) AS f
  CROSS JOIN unnest(enum_range(NULL::public.tenant_module)) AS m(module)
  WHERE public.module_enabled(t.id, m.module) IS DISTINCT FROM public.rbp_module_active(t.id, m.module || '.key')
     OR public.module_enabled(t.id, m.module) IS DISTINCT FROM (to_jsonb(f) ->> format('is_%s_active', m.module))::boolean;
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'rbp_module_active or tenant_module_flags does not match module_enabled for: %', v_bad;
  END IF;
END;
$$;

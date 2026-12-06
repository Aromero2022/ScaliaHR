-- D63 (G1), Phase 11 PR 2b: the membership of dynamic groups and of «Todos
-- los empleados», materialized in group_members and refreshed in the same
-- transaction that changes what it depends on.
--
-- What it depends on, and what each change queues (AFTER ROW triggers):
--   - a person created, or their status, deletion or anonymization: the person;
--   - a job record written or removed: its person, and its manager before and
--     after («Tiene reportes directos»);
--   - a group's criteria: the group (all of it);
--   - a group created as dynamic or system, or its kind changed: the group;
--   - a department's legal entity: every live dynamic group with a legal
--     entity criterion in the tenant (all of each).
-- The queue is an UNLOGGED table keyed by txid_current(); a deferred
-- constraint trigger on the same tables runs rbp_refresh.process() at commit.
-- The first one to fire takes everything queued for the transaction and
-- empties it, so the refresh runs once per transaction whatever the number of
-- rows, and insert_effective_record's close-and-insert leaves no member
-- removed and added back. Only the queued people (or, for a queued group, its
-- whole tenant) are looked at, and every statement filters the queued tenant.
--
-- The canonical department, location and position are those of the current
-- job record (end_date IS NULL), as the directory, direct_reports and D59 read
-- them; the legal entity comes through departments.legal_entity_id. Only
-- active people count (status ACTIVE, not deleted, not anonymized), as for
-- safeguard 3. Within a criterion the values are OR, across criteria AND, and
-- a dynamic group with no live criterion has no members; only the system
-- group means everyone. rbp_refresh.matching_user_ids is the one definition:
-- the refresh and the member preview (rbp_group_preview_count) both call it,
-- so the number shown is the number granted.
--
-- Writes: new members with source = criteria and ON CONFLICT (group_id,
-- user_id) WHERE deleted_at IS NULL DO NOTHING, so two transactions adding
-- the same person do not fail; members who no longer match are soft-deleted.
-- One GROUP_MEMBERS_REFRESHED per group that changed, with the counts and the
-- causes; the ids of the people added only when the group is granted a role
-- with a sensitive key. The entry needs a person (audit_logs.user_id): a write
-- by the platform (migrations, adminPrisma, the seed) has none and is not
-- audited here, as it is not elsewhere.
--
-- The mark (D63, «Who is writing»): while the refresh runs, a row keyed by
-- txid_current() sits in rbp_refresh.marks, an UNLOGGED table that only the
-- owner of the functions can write; it is inserted when the refresh starts and
-- deleted when it ends, in the same transaction, so nothing outlives it. Not a
-- setting: any role may set_config a custom one. The guard on group_members
-- (20261208000600) lets only a marked transaction write source = criteria or
-- add to and remove from a dynamic group. The schema is rbp_refresh, which no
-- app role may use and db:sync does not pull (schemas = auth, public).

CREATE SCHEMA rbp_refresh;
REVOKE ALL ON SCHEMA rbp_refresh FROM PUBLIC, anon, authenticated, service_role, prisma_app;

CREATE UNLOGGED TABLE rbp_refresh.marks (
  txid bigint PRIMARY KEY
);

CREATE UNLOGGED TABLE rbp_refresh.queue (
  -- A key of its own (D25's advisors): the rows are read and deleted by txid.
  id        bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  txid      bigint NOT NULL,
  tenant_id uuid   NOT NULL,
  group_id  uuid,
  user_id   uuid,
  cause     text   NOT NULL,
  CHECK (num_nonnulls(group_id, user_id) = 1)
);
CREATE INDEX rbp_refresh_queue_txid ON rbp_refresh.queue (txid);

REVOKE ALL ON rbp_refresh.marks, rbp_refresh.queue FROM PUBLIC, anon, authenticated, service_role, prisma_app;

-- Is this transaction the refresh's?
CREATE FUNCTION rbp_refresh.marked()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (SELECT 1 FROM rbp_refresh.marks m WHERE m.txid = txid_current());
$$;

-- The one definition of who meets a set of criteria (or everyone, p_all).
-- p_user_ids NULL: the whole tenant; otherwise only those people.
CREATE FUNCTION rbp_refresh.matching_user_ids(
  p_tenant_id uuid, p_all boolean,
  p_department_ids uuid[], p_location_ids uuid[], p_position_ids uuid[], p_legal_entity_ids uuid[],
  p_has_direct_reports boolean, p_user_ids uuid[])
RETURNS SETOF uuid
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT u.id
  FROM public.users u
  LEFT JOIN public.ec_job_information j
    ON j.tenant_id = u.tenant_id AND j.user_id = u.id AND j.end_date IS NULL
  LEFT JOIN public.departments d
    ON d.tenant_id = j.tenant_id AND d.id = j.department_id
  WHERE u.tenant_id = p_tenant_id
    AND u.status = 'ACTIVE' AND u.deleted_at IS NULL AND NOT u.is_anonymized
    AND (p_user_ids IS NULL OR u.id = ANY (p_user_ids))
    AND (p_all OR (
      -- No live criterion: nobody.
      (coalesce(cardinality(p_department_ids), 0) + coalesce(cardinality(p_location_ids), 0)
       + coalesce(cardinality(p_position_ids), 0) + coalesce(cardinality(p_legal_entity_ids), 0)
       + CASE WHEN p_has_direct_reports THEN 1 ELSE 0 END) > 0
      AND (coalesce(cardinality(p_department_ids), 0) = 0 OR j.department_id = ANY (p_department_ids))
      AND (coalesce(cardinality(p_location_ids), 0) = 0 OR j.location_id = ANY (p_location_ids))
      AND (coalesce(cardinality(p_position_ids), 0) = 0 OR j.position_id = ANY (p_position_ids))
      AND (coalesce(cardinality(p_legal_entity_ids), 0) = 0 OR d.legal_entity_id = ANY (p_legal_entity_ids))
      AND (p_has_direct_reports IS NOT TRUE OR EXISTS (
        SELECT 1 FROM public.ec_job_information r
        WHERE r.tenant_id = u.tenant_id AND r.end_date IS NULL AND r.manager_id = u.id AND r.user_id <> u.id))
    ));
$$;

-- Who should be a member of this group (a live dynamic or system group).
CREATE FUNCTION rbp_refresh.group_user_ids(p_tenant_id uuid, p_group_id uuid, p_user_ids uuid[])
RETURNS SETOF uuid
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT m.id
  FROM public.permission_groups pg
  CROSS JOIN LATERAL (
    SELECT
      array_agg(c.department_id)   FILTER (WHERE c.department_id IS NOT NULL)   AS deps,
      array_agg(c.location_id)     FILTER (WHERE c.location_id IS NOT NULL)     AS locs,
      array_agg(c.position_id)     FILTER (WHERE c.position_id IS NOT NULL)     AS poss,
      array_agg(c.legal_entity_id) FILTER (WHERE c.legal_entity_id IS NOT NULL) AS les,
      bool_or(c.has_direct_reports) AS hdr
    FROM public.permission_group_criteria c
    WHERE c.tenant_id = pg.tenant_id AND c.group_id = pg.id AND c.deleted_at IS NULL
  ) k
  CROSS JOIN LATERAL rbp_refresh.matching_user_ids(
    pg.tenant_id, pg.is_system, k.deps, k.locs, k.poss, k.les, k.hdr, p_user_ids) AS m(id)
  WHERE pg.tenant_id = p_tenant_id AND pg.id = p_group_id AND pg.deleted_at IS NULL
    AND (pg.is_system OR pg.kind = 'dynamic');
$$;

CREATE FUNCTION rbp_refresh.process()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tx bigint := txid_current();
  v_actor uuid := public.current_app_user_id();
  v_tenant uuid;
  v_group record;
  v_scope uuid[];
  v_users uuid[];
  v_groups uuid[];
  v_added uuid[];
  v_removed uuid[];
  v_causes text[];
BEGIN
  IF NOT EXISTS (SELECT 1 FROM rbp_refresh.queue q WHERE q.txid = v_tx) THEN
    RETURN;
  END IF;
  INSERT INTO rbp_refresh.marks (txid) VALUES (v_tx) ON CONFLICT DO NOTHING;

  FOR v_tenant IN SELECT DISTINCT q.tenant_id FROM rbp_refresh.queue q WHERE q.txid = v_tx ORDER BY 1 LOOP
    SELECT array_agg(DISTINCT q.user_id) FILTER (WHERE q.user_id IS NOT NULL),
           array_agg(DISTINCT q.group_id) FILTER (WHERE q.group_id IS NOT NULL)
    INTO v_users, v_groups
    FROM rbp_refresh.queue q WHERE q.txid = v_tx AND q.tenant_id = v_tenant;

    -- FOR SHARE: a group being edited (its row is updated first, by touchGroup,
    -- in the same transaction as its new criteria) is waited for, and then
    -- read, statement by statement in READ COMMITTED, as committed; so a job
    -- change and a new criterion that commit together never leave a membership
    -- stale. Two refreshes share the lock and never wait for each other, and an
    -- HR write never waits for the tenant's RBP lock (safeguard 3). In id order.
    FOR v_group IN
      SELECT pg.id FROM public.permission_groups pg
      WHERE pg.tenant_id = v_tenant AND pg.deleted_at IS NULL AND (pg.is_system OR pg.kind = 'dynamic')
        AND (pg.id = ANY (coalesce(v_groups, '{}')) OR v_users IS NOT NULL)
      ORDER BY pg.id
      FOR SHARE OF pg
    LOOP
      -- A queued group is looked at whole; otherwise only the queued people.
      v_scope := CASE WHEN v_group.id = ANY (coalesce(v_groups, '{}')) THEN NULL ELSE v_users END;

      WITH desired AS (
        SELECT g.id FROM rbp_refresh.group_user_ids(v_tenant, v_group.id, v_scope) AS g(id)
      ), ins AS (
        INSERT INTO public.group_members (tenant_id, group_id, user_id, source)
        SELECT v_tenant, v_group.id, d.id, 'criteria' FROM desired d
        WHERE NOT EXISTS (SELECT 1 FROM public.group_members gm
                          WHERE gm.tenant_id = v_tenant AND gm.group_id = v_group.id
                            AND gm.user_id = d.id AND gm.deleted_at IS NULL)
        ON CONFLICT (group_id, user_id) WHERE deleted_at IS NULL DO NOTHING
        RETURNING user_id
      )
      SELECT array_agg(ins.user_id ORDER BY ins.user_id) INTO v_added FROM ins;

      WITH del AS (
        UPDATE public.group_members gm SET deleted_at = now()
        WHERE gm.tenant_id = v_tenant AND gm.group_id = v_group.id AND gm.deleted_at IS NULL
          AND (v_scope IS NULL OR gm.user_id = ANY (v_scope))
          AND NOT EXISTS (SELECT 1 FROM rbp_refresh.group_user_ids(v_tenant, v_group.id, v_scope) AS g(id)
                          WHERE g.id = gm.user_id)
        RETURNING gm.user_id
      )
      SELECT array_agg(del.user_id) INTO v_removed FROM del;

      IF (v_added IS NOT NULL OR v_removed IS NOT NULL) AND v_actor IS NOT NULL THEN
        SELECT array_agg(DISTINCT q.cause ORDER BY q.cause) INTO v_causes
        FROM rbp_refresh.queue q
        WHERE q.txid = v_tx AND q.tenant_id = v_tenant
          AND (q.group_id = v_group.id OR q.user_id = ANY (coalesce(v_added, '{}') || coalesce(v_removed, '{}'))
               OR (q.user_id IS NOT NULL AND v_scope IS NOT NULL));
        INSERT INTO public.audit_logs (tenant_id, user_id, action, entity, entity_id, diff)
        VALUES (v_tenant, v_actor, 'GROUP_MEMBERS_REFRESHED', 'permission_group', v_group.id::text,
          jsonb_build_object(
            'added', coalesce(cardinality(v_added), 0),
            'removed', coalesce(cardinality(v_removed), 0),
            'causes', to_jsonb(coalesce(v_causes, '{}'))
          ) || CASE WHEN v_added IS NOT NULL AND EXISTS (
                 SELECT 1 FROM public.role_grants rg
                 JOIN public.permission_roles pr ON pr.tenant_id = rg.tenant_id AND pr.id = rg.role_id AND pr.deleted_at IS NULL
                 JOIN public.role_permissions rp ON rp.tenant_id = rg.tenant_id AND rp.role_id = rg.role_id AND rp.deleted_at IS NULL
                 JOIN public.rbp_permission_catalog c ON c.key = rp.permission_key AND c.action = rp.action
                 WHERE rg.tenant_id = v_tenant AND rg.granted_group_id = v_group.id AND rg.deleted_at IS NULL AND c.sensitive)
               THEN jsonb_build_object('added_user_ids', to_jsonb(v_added)) ELSE '{}'::jsonb END);
      END IF;
    END LOOP;
  END LOOP;

  DELETE FROM rbp_refresh.queue q WHERE q.txid = v_tx;
  DELETE FROM rbp_refresh.marks m WHERE m.txid = v_tx;
END;
$$;

-- ── Queueing ──────────────────────────────────────────────────────────
CREATE FUNCTION rbp_refresh.enqueue()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tx bigint := txid_current();
BEGIN
  IF TG_TABLE_NAME = 'users' THEN
    INSERT INTO rbp_refresh.queue (txid, tenant_id, user_id, cause) VALUES (v_tx, NEW.tenant_id, NEW.id, 'user');
  ELSIF TG_TABLE_NAME = 'ec_job_information' THEN
    INSERT INTO rbp_refresh.queue (txid, tenant_id, user_id, cause)
    SELECT DISTINCT v_tx, x.tenant_id, x.user_id, 'job'
    FROM (VALUES
      (CASE WHEN TG_OP <> 'INSERT' THEN OLD.tenant_id END, CASE WHEN TG_OP <> 'INSERT' THEN OLD.user_id END),
      (CASE WHEN TG_OP <> 'INSERT' THEN OLD.tenant_id END, CASE WHEN TG_OP <> 'INSERT' THEN OLD.manager_id END),
      (CASE WHEN TG_OP <> 'DELETE' THEN NEW.tenant_id END, CASE WHEN TG_OP <> 'DELETE' THEN NEW.user_id END),
      (CASE WHEN TG_OP <> 'DELETE' THEN NEW.tenant_id END, CASE WHEN TG_OP <> 'DELETE' THEN NEW.manager_id END)
    ) AS x(tenant_id, user_id)
    WHERE x.user_id IS NOT NULL
      -- A tenant removed with its rows (a cascade): nothing to refresh.
      AND EXISTS (SELECT 1 FROM public.tenants t WHERE t.id = x.tenant_id);
  ELSIF TG_TABLE_NAME = 'permission_group_criteria' THEN
    INSERT INTO rbp_refresh.queue (txid, tenant_id, group_id, cause) VALUES (v_tx, NEW.tenant_id, NEW.group_id, 'criteria');
  ELSIF TG_TABLE_NAME = 'permission_groups' THEN
    IF NEW.is_system OR NEW.kind = 'dynamic' THEN
      INSERT INTO rbp_refresh.queue (txid, tenant_id, group_id, cause) VALUES (v_tx, NEW.tenant_id, NEW.id, 'group');
    END IF;
  ELSE -- departments: the legal entity moved
    INSERT INTO rbp_refresh.queue (txid, tenant_id, group_id, cause)
    SELECT DISTINCT v_tx, c.tenant_id, c.group_id, 'department'
    FROM public.permission_group_criteria c
    WHERE c.tenant_id = NEW.tenant_id AND c.deleted_at IS NULL
      AND c.legal_entity_id IN (OLD.legal_entity_id, NEW.legal_entity_id);
  END IF;
  RETURN NULL;
END;
$$;

CREATE FUNCTION rbp_refresh.run()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  PERFORM rbp_refresh.process();
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION rbp_refresh.marked(), rbp_refresh.process(), rbp_refresh.enqueue(), rbp_refresh.run(),
  rbp_refresh.group_user_ids(uuid, uuid, uuid[]),
  rbp_refresh.matching_user_ids(uuid, boolean, uuid[], uuid[], uuid[], uuid[], boolean, uuid[])
  FROM PUBLIC, anon, authenticated, service_role, prisma_app;

CREATE TRIGGER users_rbp_refresh_enqueue
  AFTER INSERT OR UPDATE OF status, deleted_at, is_anonymized ON public.users
  FOR EACH ROW EXECUTE FUNCTION rbp_refresh.enqueue();
CREATE CONSTRAINT TRIGGER users_rbp_refresh
  AFTER INSERT OR UPDATE OF status, deleted_at, is_anonymized ON public.users
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION rbp_refresh.run();

CREATE TRIGGER ec_job_information_rbp_refresh_enqueue
  AFTER INSERT OR UPDATE OR DELETE ON public.ec_job_information
  FOR EACH ROW EXECUTE FUNCTION rbp_refresh.enqueue();
CREATE CONSTRAINT TRIGGER ec_job_information_rbp_refresh
  AFTER INSERT OR UPDATE OR DELETE ON public.ec_job_information
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION rbp_refresh.run();

CREATE TRIGGER permission_group_criteria_rbp_refresh_enqueue
  AFTER INSERT OR UPDATE ON public.permission_group_criteria
  FOR EACH ROW EXECUTE FUNCTION rbp_refresh.enqueue();
CREATE CONSTRAINT TRIGGER permission_group_criteria_rbp_refresh
  AFTER INSERT OR UPDATE ON public.permission_group_criteria
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION rbp_refresh.run();

CREATE TRIGGER permission_groups_rbp_refresh_enqueue
  AFTER INSERT OR UPDATE OF kind ON public.permission_groups
  FOR EACH ROW EXECUTE FUNCTION rbp_refresh.enqueue();
CREATE CONSTRAINT TRIGGER permission_groups_rbp_refresh
  AFTER INSERT OR UPDATE OF kind ON public.permission_groups
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION rbp_refresh.run();

CREATE TRIGGER departments_rbp_refresh_enqueue
  AFTER UPDATE OF legal_entity_id ON public.departments
  FOR EACH ROW WHEN (OLD.legal_entity_id IS DISTINCT FROM NEW.legal_entity_id)
  EXECUTE FUNCTION rbp_refresh.enqueue();
CREATE CONSTRAINT TRIGGER departments_rbp_refresh
  AFTER UPDATE OF legal_entity_id ON public.departments
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  WHEN (OLD.legal_entity_id IS DISTINCT FROM NEW.legal_entity_id)
  EXECUTE FUNCTION rbp_refresh.run();

-- ── The member preview ────────────────────────────────────────────────
-- A count, never a list, computed by the same function as the refresh; under
-- 5 it returns NULL («menos de 5»). Tenant from the session's claims, never
-- an argument; for holders of admin.manage_permission_groups (edit) only. The
-- Server Action rate-limits it like a write.
CREATE FUNCTION public.rbp_group_preview_count(
  p_department_ids uuid[], p_location_ids uuid[], p_position_ids uuid[], p_legal_entity_ids uuid[],
  p_has_direct_reports boolean)
RETURNS integer
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := public.requesting_tenant_id();
  v_count integer;
BEGIN
  IF v_tenant IS NULL OR NOT public.rbp_has_permission('admin.manage_permission_groups', 'edit') THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'rbp.forbidden';
  END IF;
  SELECT count(*)::integer INTO v_count
  FROM rbp_refresh.matching_user_ids(v_tenant, false, p_department_ids, p_location_ids, p_position_ids,
                                     p_legal_entity_ids, p_has_direct_reports, NULL);
  RETURN CASE WHEN v_count < 5 THEN NULL ELSE v_count END;
END;
$$;

REVOKE ALL ON FUNCTION public.rbp_group_preview_count(uuid[], uuid[], uuid[], uuid[], boolean)
  FROM PUBLIC, anon, authenticated, service_role, prisma_app;
GRANT EXECUTE ON FUNCTION public.rbp_group_preview_count(uuid[], uuid[], uuid[], uuid[], boolean) TO prisma_app;

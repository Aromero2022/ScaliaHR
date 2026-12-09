-- D65 (Phase 11, PR 4c, point 4a): picklist_codes_check refuses a writer
-- without a tenant, and locks the picklist with the value.
--
-- 1. With requesting_tenant_id() NULL and a writer that is not the platform
--    (rbp_writer_is_platform(): session_user postgres or supabase_admin), the
--    write is refused with 42501 picklist.no_tenant. Until now such a row took
--    the «another tenant» branch (NEW.tenant_id IS DISTINCT FROM NULL) and was
--    not checked, and service_role does not go through RLS. Every writer of
--    the four tables was listed first (D65, PR 4c): the app writes as
--    authenticated or through SECURITY DEFINER functions called with the
--    session's tenant, and the seed, migrations, scripts and tests that write
--    without a tenant connect as postgres.
-- 2. FOR SHARE OF p, v: the picklist row is locked too, so a deactivation of
--    the whole picklist (picklists_in_use_guard, 20261213000200) waits for an
--    EC write that is choosing one of its values, as a value's does.

CREATE OR REPLACE FUNCTION public.picklist_codes_check()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_new  jsonb := to_jsonb(NEW);
  v_prev jsonb;
  v_date date;
  v_code text;
  b      record;
BEGIN
  IF public.rbp_writer_is_platform() THEN
    RETURN NEW;
  END IF;

  -- PR 4c (D65, point 4a): a writer that is not the platform and carries no
  -- tenant is refused. Before, such a row (service_role through PostgREST, or
  -- prisma_app without claims) skipped every check below, and service_role
  -- does not go through RLS either. No such writer existed when this was
  -- written (the inventory of the four tables' writers: docs/ARCHITECTURE.md,
  -- D65, Implementation (Phase 11 PR 4c), point 4a).
  IF public.requesting_tenant_id() IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'picklist.no_tenant';
  END IF;

  -- A row for another tenant than the session's is not checked here: RLS
  -- refuses it (42501) after this trigger, and checking first would answer
  -- 23514 instead, telling the writer whether a code exists in that tenant.
  IF NEW.tenant_id IS DISTINCT FROM public.requesting_tenant_id() THEN
    RETURN NEW;
  END IF;

  IF TG_TABLE_NAME = 'skill_ontology' THEN
    v_date := current_date;
  ELSE
    v_date := (v_new ->> 'start_date')::date;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    v_prev := to_jsonb(OLD);
  ELSIF TG_TABLE_NAME <> 'skill_ontology' THEN
    EXECUTE format(
      'SELECT to_jsonb(r) FROM public.%I r
       WHERE r.tenant_id = $1 AND r.user_id = $2 AND r.start_date <= $3 AND r.id <> $4
       ORDER BY r.start_date DESC, r.created_at DESC
       LIMIT 1',
      TG_TABLE_NAME)
    INTO v_prev
    USING NEW.tenant_id, (v_new ->> 'user_id')::uuid, v_date, (v_new ->> 'id')::uuid;
  END IF;

  FOR b IN
    SELECT f.column_name, f.picklist_code
    FROM public.picklist_field_bindings() f
    WHERE f.table_name = TG_TABLE_NAME
  LOOP
    v_code := v_new ->> b.column_name;
    CONTINUE WHEN v_code IS NULL;
    CONTINUE WHEN v_prev IS NOT NULL AND (v_prev ->> b.column_name) IS NOT DISTINCT FROM v_code;

    -- FOR SHARE: a deactivation of this value, or of its whole picklist (PR 4c,
    -- picklists_in_use_guard), waits for this write to commit, and its in-use check then
    -- sees the record; a deactivation already under way makes this one wait and find the
    -- value or the picklist inactive. Neither commits around the other.
    PERFORM 1
    FROM public.picklists p
    JOIN public.picklist_values v ON v.tenant_id = p.tenant_id AND v.picklist_id = p.id
    WHERE p.tenant_id = NEW.tenant_id
      AND p.code = b.picklist_code
      AND p.status = 'active'
      AND v.external_code = v_code
      AND v.status = 'active'
      AND v.effective_start <= v_date
      AND (v.effective_end IS NULL OR v_date <= v.effective_end)
    FOR SHARE OF p, v;
    IF NOT FOUND THEN
      RAISE EXCEPTION USING
        ERRCODE = '23514',
        MESSAGE = 'picklist.code_not_offered',
        DETAIL  = b.column_name,
        HINT    = b.picklist_code;
    END IF;
  END LOOP;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.picklist_codes_check() FROM PUBLIC, anon, authenticated, service_role, prisma_app;

COMMENT ON FUNCTION public.picklist_codes_check() IS
  'D65 (PR 4b, 4c): refuses a new or changed picklist code that is not an active value valid on the record''s date (picklist.code_not_offered), and a writer without a tenant that is not the platform (42501 picklist.no_tenant); unchanged codes and the platform are not checked.';

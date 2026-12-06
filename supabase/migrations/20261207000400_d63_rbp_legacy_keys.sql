-- D63, Phase 11 PR 2a: legacy permission keys, before the catalog.
--
-- A database seeded by the v1 migrations may hold keys of the form
-- tih.ontology.view (20261023090000_rbp_tih_seeds.sql), carried into
-- permission_key by 20261023040000 with an action guessed from the name
-- (anything without «manage» became view, so tih.ontology.edit reads as view).
-- The catalog (20261207000500) knows them as (tih.ontology, view|edit), and its
-- FK covers every row, deleted ones too, so each legacy row is rewritten to
-- the canonical pair: in place when the role has no live row for that pair
-- yet, or soft-deleted first and then rewritten when it has one (the partial
-- unique index counts live rows only). Nothing is lost and nothing is
-- duplicated. A key that is not one of these is left alone; the catalog
-- migration refuses to run while one remains, so a human decides.
--
-- Idempotent; the local database and every tenant created by
-- create-tenant.ts hold none of these keys.

-- legacy:begin
DO $$
DECLARE
  r record;
  v_key text;
  v_action public.rbp_action;
  v_rewritten integer := 0;
  v_retired integer := 0;
BEGIN
  FOR r IN
    SELECT rp.id, rp.role_id, rp.field_key, rp.permission_key, rp.deleted_at
    FROM public.role_permissions rp
    WHERE rp.permission_key ~ '^tih\.(ontology|job_requirements|employee_skills)\.(view|edit)$'
    ORDER BY rp.deleted_at NULLS FIRST, rp.created_at, rp.id
  LOOP
    v_key := substring(r.permission_key FROM '^(.*)\.[a-z]+$');
    v_action := substring(r.permission_key FROM '\.([a-z]+)$')::public.rbp_action;

    IF r.deleted_at IS NULL AND EXISTS (
      SELECT 1 FROM public.role_permissions live
      WHERE live.role_id = r.role_id AND live.deleted_at IS NULL
        AND live.permission_key = v_key AND live.action = v_action
        AND coalesce(live.field_key, '') = coalesce(r.field_key, ''))
    THEN
      UPDATE public.role_permissions SET deleted_at = now() WHERE id = r.id;
      v_retired := v_retired + 1;
    END IF;

    UPDATE public.role_permissions SET permission_key = v_key, action = v_action WHERE id = r.id;
    v_rewritten := v_rewritten + 1;
  END LOOP;

  IF v_rewritten > 0 THEN
    RAISE NOTICE 'D63 legacy keys: % rows rewritten, % of them retired as duplicates', v_rewritten, v_retired;
  END IF;
END;
$$;
-- legacy:end

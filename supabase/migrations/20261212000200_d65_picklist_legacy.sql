-- D65 (Phase 11, PR 4b): which field reads which picklist, and the legacy
-- free texts as inactive values (decision 7).
--
-- picklist_field_bindings() is the one list of consuming fields: the legacy
-- step below, the write-time triggers and the in-use rule (later migrations
-- of this PR) all read it. A field names the picklist its new values come
-- from; nationality also names where its legacy texts go (decision 5: a
-- nationality is a country code, and the old texts live in
-- nationality_legacy, which no form offers).
--
-- The legacy step: every distinct text a tenant has stored in a consuming
-- field that is not a value of its picklist becomes an inactive value whose
-- external code and es-MX label are that exact text. Nothing stored changes:
-- this only inserts into the picklist tables. A blank text is no value and is
-- skipped. A text the code CHECK refuses (over 128 characters, or with control
-- characters) stops the migration rather than being changed.

CREATE FUNCTION public.picklist_field_bindings()
RETURNS TABLE (table_name text, column_name text, picklist_code text, legacy_picklist_code text)
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  VALUES
    ('ec_personal_information', 'gender',         'gender',         'gender'),
    ('ec_personal_information', 'marital_status', 'marital_status', 'marital_status'),
    ('ec_personal_information', 'nationality',    'country',        'nationality_legacy'),
    ('ec_personal_information', 'country',        'country',        'country'),
    ('ec_personal_information', 'event_reason',   'event_reason',   'event_reason'),
    ('ec_job_information',      'event_reason',   'event_reason',   'event_reason'),
    ('ec_compensation',         'currency',       'currency',       'currency'),
    ('ec_compensation',         'pay_group',      'pay_group',      'pay_group'),
    ('ec_compensation',         'event_reason',   'event_reason',   'event_reason'),
    ('skill_ontology',          'category',       'skill_category', 'skill_category')
$$;

CREATE FUNCTION public.picklists_absorb_legacy(p_tenant_id uuid)
RETURNS void
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  b record;
BEGIN
  FOR b IN SELECT * FROM public.picklist_field_bindings() LOOP
    EXECUTE format(
      $q$
      INSERT INTO public.picklist_values (tenant_id, picklist_id, external_code, sort_order, status, effective_start)
      SELECT $1, lp.id, t.code, 100000, 'inactive', DATE '1900-01-01'
      FROM (SELECT DISTINCT r.%1$I AS code FROM public.%2$I r
            WHERE r.tenant_id = $1 AND r.%1$I IS NOT NULL AND btrim(r.%1$I::text) <> '') t
      JOIN public.picklists lp ON lp.tenant_id = $1 AND lp.code = $3
      WHERE NOT EXISTS (
        SELECT 1 FROM public.picklist_values v
        JOIN public.picklists p ON p.tenant_id = v.tenant_id AND p.id = v.picklist_id
        WHERE v.tenant_id = $1 AND p.code IN ($2, $3) AND v.external_code = t.code
      )
      ON CONFLICT (tenant_id, picklist_id, external_code) DO NOTHING
      $q$,
      b.column_name, b.table_name)
    USING p_tenant_id, b.picklist_code, b.legacy_picklist_code;
  END LOOP;

  -- Their es-MX label is their text (the deferred check wants one per value at COMMIT).
  INSERT INTO public.picklist_value_labels (tenant_id, value_id, locale, label)
  SELECT v.tenant_id, v.id, 'es-MX', v.external_code
  FROM public.picklist_values v
  WHERE v.tenant_id = p_tenant_id
    AND NOT EXISTS (
      SELECT 1 FROM public.picklist_value_labels l
      WHERE l.tenant_id = v.tenant_id AND l.value_id = v.id AND l.locale = 'es-MX'
    )
  ON CONFLICT DO NOTHING;
END;
$$;

REVOKE ALL ON FUNCTION public.picklist_field_bindings() FROM PUBLIC, anon, authenticated, service_role, prisma_app;
REVOKE ALL ON FUNCTION public.picklists_absorb_legacy(uuid) FROM PUBLIC, anon, authenticated, service_role, prisma_app;

COMMENT ON FUNCTION public.picklist_field_bindings() IS
  'D65 (PR 4b): the fields that store picklist codes, the picklist their new values come from, and where their legacy texts go.';
COMMENT ON FUNCTION public.picklists_absorb_legacy(uuid) IS
  'D65 (PR 4b, decision 7): each distinct stored text of a consuming field that is not a value becomes an inactive value (code and es-MX label = the text); stored rows are not touched; idempotent; platform only.';

DO $$
DECLARE
  v_tenant uuid;
BEGIN
  FOR v_tenant IN SELECT id FROM public.tenants ORDER BY id LOOP
    PERFORM public.picklists_absorb_legacy(v_tenant);
  END LOOP;
END;
$$;

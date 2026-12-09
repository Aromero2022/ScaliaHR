-- D66 (Phase 11 PR 5c, decisions 8, 9 and 20 of section (c)): the reasons of
-- every tenant move from the event_reason picklist to the object «Motivo del
-- evento», and the picklist stays, system and inactive. Nothing is deleted,
-- and no stored EC code changes: every code an EC record stores is a reason
-- afterwards (checked at the end).
--
-- Per tenant (event_reasons_migrate_tenant):
-- 1. every value of its event_reason picklist becomes a reason with the same
--    code, its es-MX and en-US labels and its validity. The seven system
--    values take their event (ANNUAL_REVIEW is a PAY_CHANGE) and keep their
--    status; every other value (legacy texts and the tenant's own reasons)
--    comes over inactive and without an event, for the tenant to give it one
--    before turning it on;
-- 2. the system reasons it lacks are added (event_reasons_seed_system), as
--    createTenant and seed.sql do for new tenants;
-- 3. any code an EC record stores that is still not a reason becomes an
--    inactive reason without an event, named by its code
--    (event_reasons_absorb_legacy), as D65 absorbed legacy texts;
-- 4. one platform entry in audit_logs says what moved.
-- Then the event_reason picklist of every tenant is turned off. The functions
-- are the platform's (migrations, seed.sql, createTenant); nobody else may
-- run them.

-- ─── 1. The system reasons ──────────────────────────────────────────────────

CREATE FUNCTION public.event_reasons_system()
RETURNS TABLE (code text, event text, label text)
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  VALUES
    ('HIRE',          'HIRE',        'Contratación'),
    ('REHIRE',        'REHIRE',      'Recontratación'),
    ('PROMOTION',     'PROMOTION',   'Promoción'),
    ('TRANSFER',      'TRANSFER',    'Transferencia'),
    ('PAY_CHANGE',    'PAY_CHANGE',  'Ajuste salarial'),
    ('ANNUAL_REVIEW', 'PAY_CHANGE',  'Revisión anual'),
    ('DATA_CHANGE',   'DATA_CHANGE', 'Cambio de datos')
$$;

CREATE FUNCTION public.event_reasons_seed_system(p_tenant_id uuid)
RETURNS integer
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_done integer;
BEGIN
  INSERT INTO public.event_reasons (tenant_id, code, name, event, status, effective_start)
  SELECT p_tenant_id, s.code, s.label, s.event, 'active', DATE '1900-01-01'
  FROM public.event_reasons_system() s
  ON CONFLICT (tenant_id, code) DO NOTHING;
  GET DIAGNOSTICS v_done = ROW_COUNT;
  RETURN v_done;
END;
$$;

CREATE FUNCTION public.event_reasons_absorb_legacy(p_tenant_id uuid)
RETURNS integer
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  b      record;
  v_n    integer;
  v_done integer := 0;
BEGIN
  FOR b IN
    SELECT f.table_name, f.column_name
    FROM public.picklist_field_bindings() f
    WHERE f.target_kind = 'object' AND f.object_code = 'event_reason'
  LOOP
    EXECUTE format(
      $q$
      INSERT INTO public.event_reasons (tenant_id, code, name, event, status, effective_start)
      SELECT $1, t.code, t.code, NULL, 'inactive', DATE '1900-01-01'
      FROM (SELECT DISTINCT r.%1$I AS code FROM public.%2$I r
            WHERE r.tenant_id = $1 AND r.%1$I IS NOT NULL AND btrim(r.%1$I) <> '') t
      ON CONFLICT (tenant_id, code) DO NOTHING
      $q$,
      b.column_name, b.table_name)
    USING p_tenant_id;
    GET DIAGNOSTICS v_n = ROW_COUNT;
    v_done := v_done + v_n;
  END LOOP;
  RETURN v_done;
END;
$$;

-- ─── 2. One tenant ───────────────────────────────────────────────────────────

CREATE FUNCTION public.event_reasons_migrate_tenant(p_tenant_id uuid)
RETURNS void
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_copied   integer;
  v_active   integer;
  v_seeded   integer;
  v_absorbed integer;
  v_demoted  jsonb;
  v_sys_off  jsonb;
BEGIN
  -- Once per tenant: a tenant already migrated has its entry, and a second
  -- run changes nothing and writes nothing.
  IF EXISTS (SELECT 1 FROM public.audit_logs WHERE tenant_id = p_tenant_id AND action = 'EVENT_REASONS_MIGRATED') THEN
    RETURN;
  END IF;

  -- What the audit names: the tenant's active values that come over inactive
  -- (not system values), and the system values the tenant had turned off.
  SELECT coalesce(jsonb_agg(v.external_code ORDER BY v.external_code) FILTER (WHERE s.code IS NULL), '[]'::jsonb),
         coalesce(jsonb_agg(v.external_code ORDER BY v.external_code) FILTER (WHERE s.code IS NOT NULL), '[]'::jsonb)
  INTO v_demoted, v_sys_off
  FROM public.picklists p
  JOIN public.picklist_values v ON v.tenant_id = p.tenant_id AND v.picklist_id = p.id
  LEFT JOIN public.event_reasons_system() s ON s.code = v.external_code
  WHERE p.tenant_id = p_tenant_id AND p.code = 'event_reason'
    AND ((s.code IS NULL AND v.status = 'active') OR (s.code IS NOT NULL AND v.status <> 'active'));

  INSERT INTO public.event_reasons (tenant_id, code, name, event, status, effective_start, effective_end)
  SELECT v.tenant_id, v.external_code, coalesce(es.label, v.external_code), s.event,
         CASE WHEN s.code IS NULL THEN 'inactive' ELSE v.status END,
         v.effective_start, v.effective_end
  FROM public.picklists p
  JOIN public.picklist_values v ON v.tenant_id = p.tenant_id AND v.picklist_id = p.id
  LEFT JOIN public.picklist_value_labels es ON es.tenant_id = v.tenant_id AND es.value_id = v.id AND es.locale = 'es-MX'
  LEFT JOIN public.event_reasons_system() s ON s.code = v.external_code
  WHERE p.tenant_id = p_tenant_id AND p.code = 'event_reason'
  ON CONFLICT (tenant_id, code) DO NOTHING;
  GET DIAGNOSTICS v_copied = ROW_COUNT;

  INSERT INTO public.event_reason_labels (tenant_id, record_id, locale, label)
  SELECT r.tenant_id, r.id, 'en-US', en.label
  FROM public.picklists p
  JOIN public.picklist_values v ON v.tenant_id = p.tenant_id AND v.picklist_id = p.id
  JOIN public.picklist_value_labels en ON en.tenant_id = v.tenant_id AND en.value_id = v.id AND en.locale = 'en-US'
  JOIN public.event_reasons r ON r.tenant_id = v.tenant_id AND r.code = v.external_code
  WHERE p.tenant_id = p_tenant_id AND p.code = 'event_reason'
  ON CONFLICT DO NOTHING;

  v_seeded := public.event_reasons_seed_system(p_tenant_id);
  v_absorbed := public.event_reasons_absorb_legacy(p_tenant_id);

  SELECT count(*) INTO v_active FROM public.event_reasons r WHERE r.tenant_id = p_tenant_id AND r.status = 'active';

  PERFORM public.platform_write_audit_log(
    p_tenant_id, 'EVENT_REASONS_MIGRATED', 'event_reasons', NULL,
    jsonb_build_object('from_picklist', v_copied, 'system_added', v_seeded,
                       'absorbed_from_records', v_absorbed, 'active', v_active,
                       'deactivated', jsonb_array_length(v_demoted), 'deactivated_codes', v_demoted,
                       'system_inactive_codes', v_sys_off));
END;
$$;

REVOKE ALL ON FUNCTION public.event_reasons_system() FROM PUBLIC, anon, authenticated, service_role, prisma_app;
REVOKE ALL ON FUNCTION public.event_reasons_seed_system(uuid) FROM PUBLIC, anon, authenticated, service_role, prisma_app;
REVOKE ALL ON FUNCTION public.event_reasons_absorb_legacy(uuid) FROM PUBLIC, anon, authenticated, service_role, prisma_app;
REVOKE ALL ON FUNCTION public.event_reasons_migrate_tenant(uuid) FROM PUBLIC, anon, authenticated, service_role, prisma_app;

COMMENT ON FUNCTION public.event_reasons_seed_system(uuid) IS
  'D66 (PR 5c): adds the system reasons a tenant lacks (active, with their event, from 1900-01-01); idempotent; platform only (migrations, seed.sql, createTenant).';
COMMENT ON FUNCTION public.event_reasons_absorb_legacy(uuid) IS
  'D66 (PR 5c): each distinct event_reason code an EC record stores that is not a reason becomes an inactive reason without an event (name = the code); stored rows are not touched; idempotent; platform only.';
COMMENT ON FUNCTION public.event_reasons_migrate_tenant(uuid) IS
  'D66 (PR 5c): moves a tenant''s event_reason picklist values to the object event_reason, adds the system reasons and absorbs stored codes, and writes one platform audit entry (with the codes that came over inactive); once per tenant: a tenant that already has its entry is left as it is; platform only.';

-- ─── 3. Every tenant, then the picklist turns off ───────────────────────────

DO $$
DECLARE
  v_tenant uuid;
BEGIN
  FOR v_tenant IN SELECT id FROM public.tenants ORDER BY id LOOP
    PERFORM public.event_reasons_migrate_tenant(v_tenant);
  END LOOP;
END;
$$;

UPDATE public.picklists SET status = 'inactive'
WHERE code = 'event_reason' AND is_system AND status <> 'inactive';

DO $$
DECLARE
  v_bad text;
BEGIN
  IF EXISTS (SELECT 1 FROM public.picklist_field_bindings() f
             WHERE 'event_reason' IN (f.picklist_code, f.legacy_picklist_code)) THEN
    RAISE EXCEPTION 'D66: a binding still points at the event_reason picklist';
  END IF;

  SELECT string_agg(DISTINCT x.tenant_id::text || ' ' || x.code, ', ') INTO v_bad
  FROM (
    SELECT tenant_id, event_reason AS code FROM public.ec_job_information WHERE event_reason IS NOT NULL AND btrim(event_reason) <> ''
    UNION ALL
    SELECT tenant_id, event_reason FROM public.ec_compensation WHERE event_reason IS NOT NULL AND btrim(event_reason) <> ''
    UNION ALL
    SELECT tenant_id, event_reason FROM public.ec_personal_information WHERE event_reason IS NOT NULL AND btrim(event_reason) <> ''
  ) x
  WHERE NOT EXISTS (SELECT 1 FROM public.event_reasons r WHERE r.tenant_id = x.tenant_id AND r.code = x.code);
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'D66: stored EC codes that are not reasons: %', v_bad;
  END IF;

  SELECT string_agg(r.tenant_id::text || ' ' || r.code || ' ' || r.event, ', ') INTO v_bad
  FROM public.event_reasons r
  WHERE r.event IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.picklists p
    JOIN public.picklist_values v ON v.tenant_id = p.tenant_id AND v.picklist_id = p.id
    WHERE p.tenant_id = r.tenant_id AND p.code = 'ec_event' AND v.external_code = r.event
  );
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'D66: reasons whose event is not an ec_event value: %', v_bad;
  END IF;

  SELECT string_agg(t.id::text, ', ') INTO v_bad
  FROM public.tenants t
  WHERE (SELECT count(*) FROM public.event_reasons r
          JOIN public.event_reasons_system() s ON s.code = r.code
         WHERE r.tenant_id = t.id) <> 7
     -- A system reason has its event; its status is the tenant's (kept from the picklist).
     OR EXISTS (SELECT 1 FROM public.event_reasons r
                JOIN public.event_reasons_system() s ON s.code = r.code
                WHERE r.tenant_id = t.id AND r.event IS DISTINCT FROM s.event)
     OR EXISTS (SELECT 1 FROM public.picklists p
                WHERE p.tenant_id = t.id AND p.code = 'event_reason' AND p.status <> 'inactive')
     OR (SELECT count(*) FROM public.audit_logs a
         WHERE a.tenant_id = t.id AND a.actor_kind = 'platform' AND a.action = 'EVENT_REASONS_MIGRATED') <> 1;
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'D66: tenants not migrated: %', v_bad;
  END IF;
END;
$$;

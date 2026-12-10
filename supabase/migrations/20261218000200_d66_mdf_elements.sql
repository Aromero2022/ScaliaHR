-- D66 (Phase 11 PR 5e, section (d), «Employee Central»): the three EC tables
-- as element rows of the registry, whose field configuration the tenant
-- publishes (20261218000300), and the field → picklist map as registry data.
--
-- 1. mdf_fields gains three columns. Two say what picklist_field_bindings()
--    said:
--    - code_reference: an object field whose column stores the referenced
--      record's code (the three event_reason columns of EC store an event
--      reason's code, checked by picklist_codes_check), not its id. Only with
--      data_type 'object'.
--    - legacy_picklist_code: the legacy picklist whose codes a picklist field
--      may still hold (D65's PR 4b). Only with data_type 'picklist'.
--    The third is base_visible: whether the platform's own screens show the
--    field, the default of «visible» in a tenant's configuration (as
--    base_required is of «required»). It is false for the four columns of
--    ec_personal_information that the platform's dialog does not capture
--    (date of birth, CURP, RFC, second address line): with no published
--    version nothing changes, and a tenant that makes one visible (and so
--    may make it required) gets its input in the dialog.
-- 2. The element rows: ec_job_information, ec_compensation and
--    ec_personal_information, module ec, no key (the framework never lists,
--    writes or transports an element's records, D61; the EC actions keep
--    their keys), not transportable, no validity window of the framework
--    (their records are dated by start_date and end_date). Their fields are
--    every column outside the element's contract (id, tenant_id, user_id,
--    start_date, end_date, sequence, created_at, updated_at) except three
--    that the closed list of types cannot describe (the user's answer of
--    2026-12-10): position_id (positions stay out of the framework, decision
--    7), manager_id (a user, not an object) and ec_compensation.frequency (a
--    database enum). Those three keep their platform rules and have no
--    configuration until Position Management (Phase 14);
--    mdf-registry.test.ts lists them.
--    base_required: what the column requires (NOT NULL) or the platform's
--    forms require (country and the event reason). The tenant can only
--    tighten (20261218000300). sensitive: the CURP, the RFC, the salary and
--    the bonus target.
-- 3. picklist_field_bindings() reads the registry: every picklist field and
--    every code reference, plus the one binding outside the framework
--    (skill_ontology.category, D65). Its rows do not change: the check at the
--    end compares them with the 13 rows of 20261216000400 and fails on any
--    difference. It becomes STABLE (it reads tables); no caller is IMMUTABLE,
--    and none is used in an index, a CHECK or a generated column. Only
--    SECURITY DEFINER functions and migrations call it (EXECUTE is its
--    owner's alone), so FORCE RLS on the registry still returns its rows.
--
-- A tenant may point a picklist field at one of its own picklists only where
-- the platform marks the field rebindable (section (d)); no field is, so the
-- registry has no such column yet.

-- ─── 1. The registry's new columns ───────────────────────────────────────────

ALTER TABLE public.mdf_fields
  ADD COLUMN code_reference       boolean NOT NULL DEFAULT false,
  ADD COLUMN legacy_picklist_code text,
  ADD COLUMN base_visible         boolean NOT NULL DEFAULT true,
  ADD CONSTRAINT mdf_fields_code_reference_object CHECK (NOT code_reference OR data_type = 'object'),
  ADD CONSTRAINT mdf_fields_legacy_picklist CHECK (legacy_picklist_code IS NULL OR data_type = 'picklist'),
  ADD CONSTRAINT mdf_fields_legacy_picklist_format CHECK (legacy_picklist_code ~ '^[a-z][a-z0-9_]{1,62}$'),
  -- What the platform requires, it shows.
  ADD CONSTRAINT mdf_fields_base_required_visible CHECK (base_visible OR NOT base_required);

COMMENT ON COLUMN public.mdf_fields.code_reference IS
  'D66 (PR 5e): an object field whose column stores the referenced record''s code (checked by picklist_codes_check), not its id.';
COMMENT ON COLUMN public.mdf_fields.base_visible IS
  'D66 (PR 5e): whether the platform''s screens show the field: the default of visible in a tenant''s configuration.';
COMMENT ON COLUMN public.mdf_fields.legacy_picklist_code IS
  'D66 (PR 5e): the legacy picklist whose codes a picklist field may still hold (D65, PR 4b).';

-- The foundation picklist fields that may hold a legacy code (20261215000400).
UPDATE public.mdf_fields SET legacy_picklist_code = 'country'
WHERE (object_code, field_code) IN (('legal_entity', 'country'), ('location', 'country'));

-- ─── 2. The elements of Employee Central ─────────────────────────────────────

INSERT INTO public.mdf_objects
  (code, kind, table_name, labels_table, code_column, name_column, module, rbp_key, rbp_action,
   effective_dating, transportable, label_key, sort_order)
VALUES
  ('ec_job_information',      'element', 'ec_job_information',      NULL, NULL, NULL, 'ec', NULL, NULL, NULL, false, 'ec_job_information',      110),
  ('ec_compensation',         'element', 'ec_compensation',         NULL, NULL, NULL, 'ec', NULL, NULL, NULL, false, 'ec_compensation',         120),
  ('ec_personal_information', 'element', 'ec_personal_information', NULL, NULL, NULL, 'ec', NULL, NULL, NULL, false, 'ec_personal_information', 130);

INSERT INTO public.mdf_fields
  (object_code, field_code, column_name, data_type, base_required, updatable, sensitive,
   picklist_code, ref_object_code, min_length, max_length, text_format, sort_order,
   code_reference, legacy_picklist_code)
VALUES
  ('ec_job_information', 'job_title',              'job_title',              'text',     true,  true, false, NULL,             NULL,                 NULL, NULL, NULL, 10,  false, NULL),
  ('ec_job_information', 'department',             'department_id',          'object',   false, true, false, NULL,             'department',         NULL, NULL, NULL, 20,  false, NULL),
  ('ec_job_information', 'job_classification',     'job_classification_id',  'object',   false, true, false, NULL,             'job_classification', NULL, NULL, NULL, 30,  false, NULL),
  ('ec_job_information', 'location',               'location_id',            'object',   false, true, false, NULL,             'location',           NULL, NULL, NULL, 40,  false, NULL),
  ('ec_job_information', 'event_reason',           'event_reason',           'object',   true,  true, false, NULL,             'event_reason',       NULL, NULL, NULL, 50,  true,  NULL),

  ('ec_compensation',    'base_salary',            'base_salary',            'decimal',  true,  true, true,  NULL,             NULL,                 NULL, NULL, NULL, 10,  false, NULL),
  ('ec_compensation',    'currency',               'currency',               'picklist', true,  true, false, 'currency',       NULL,                 NULL, NULL, NULL, 20,  false, 'currency'),
  ('ec_compensation',    'bonus_target',           'bonus_target',           'decimal',  false, true, true,  NULL,             NULL,                 NULL, NULL, NULL, 30,  false, NULL),
  ('ec_compensation',    'pay_group',              'pay_group',              'picklist', false, true, false, 'pay_group',      NULL,                 NULL, NULL, NULL, 40,  false, 'pay_group'),
  ('ec_compensation',    'event_reason',           'event_reason',           'object',   true,  true, false, NULL,             'event_reason',       NULL, NULL, NULL, 50,  true,  NULL),

  ('ec_personal_information', 'first_name',              'first_name',              'text',     true,  true, false, NULL,             NULL,           NULL, NULL, NULL, 10,  false, NULL),
  ('ec_personal_information', 'middle_name',             'middle_name',             'text',     false, true, false, NULL,             NULL,           NULL, NULL, NULL, 20,  false, NULL),
  ('ec_personal_information', 'last_name',               'last_name',               'text',     true,  true, false, NULL,             NULL,           NULL, NULL, NULL, 30,  false, NULL),
  ('ec_personal_information', 'date_of_birth',           'date_of_birth',           'date',     false, true, false, NULL,             NULL,           NULL, NULL, NULL, 40,  false, NULL),
  ('ec_personal_information', 'gender',                  'gender',                  'picklist', false, true, false, 'gender',         NULL,           NULL, NULL, NULL, 50,  false, 'gender'),
  ('ec_personal_information', 'marital_status',          'marital_status',          'picklist', false, true, false, 'marital_status', NULL,           NULL, NULL, NULL, 60,  false, 'marital_status'),
  ('ec_personal_information', 'nationality',             'nationality',             'picklist', false, true, false, 'country',        NULL,           NULL, NULL, NULL, 70,  false, 'nationality_legacy'),
  ('ec_personal_information', 'national_id',             'national_id',             'text',     false, true, true,  NULL,             NULL,           NULL, NULL, NULL, 80,  false, NULL),
  ('ec_personal_information', 'tax_id',                  'tax_id',                  'text',     false, true, true,  NULL,             NULL,           NULL, NULL, NULL, 90,  false, NULL),
  ('ec_personal_information', 'phone',                   'phone',                   'text',     false, true, false, NULL,             NULL,           NULL, NULL, NULL, 100, false, NULL),
  ('ec_personal_information', 'personal_email',          'personal_email',          'text',     false, true, false, NULL,             NULL,           NULL, NULL, NULL, 110, false, NULL),
  ('ec_personal_information', 'address_line1',           'address_line1',           'text',     false, true, false, NULL,             NULL,           NULL, NULL, NULL, 120, false, NULL),
  ('ec_personal_information', 'address_line2',           'address_line2',           'text',     false, true, false, NULL,             NULL,           NULL, NULL, NULL, 130, false, NULL),
  ('ec_personal_information', 'city',                    'city',                    'text',     false, true, false, NULL,             NULL,           NULL, NULL, NULL, 140, false, NULL),
  ('ec_personal_information', 'state',                   'state',                   'text',     false, true, false, NULL,             NULL,           NULL, NULL, NULL, 150, false, NULL),
  ('ec_personal_information', 'postal_code',             'postal_code',             'text',     false, true, false, NULL,             NULL,           NULL, NULL, NULL, 160, false, NULL),
  ('ec_personal_information', 'country',                 'country',                 'picklist', true,  true, false, 'country',        NULL,           NULL, NULL, NULL, 170, false, 'country'),
  ('ec_personal_information', 'emergency_contact_name',  'emergency_contact_name',  'text',     false, true, false, NULL,             NULL,           NULL, NULL, NULL, 180, false, NULL),
  ('ec_personal_information', 'emergency_contact_phone', 'emergency_contact_phone', 'text',     false, true, false, NULL,             NULL,           NULL, NULL, NULL, 190, false, NULL),
  ('ec_personal_information', 'event_reason',            'event_reason',            'object',   true,  true, false, NULL,             'event_reason', NULL, NULL, NULL, 200, true,  NULL);

-- ─── 3. The field → picklist map, from the registry ──────────────────────────

CREATE OR REPLACE FUNCTION public.picklist_field_bindings()
RETURNS TABLE (
  table_name           text,
  column_name          text,
  target_kind          text,
  picklist_code        text,
  object_code          text,
  legacy_picklist_code text
)
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT o.table_name,
         f.column_name,
         CASE WHEN f.data_type = 'picklist' THEN 'picklist' ELSE 'object' END,
         f.picklist_code,
         CASE WHEN f.code_reference THEN f.ref_object_code END,
         f.legacy_picklist_code
  FROM public.mdf_fields f
  JOIN public.mdf_objects o ON o.code = f.object_code
  WHERE f.data_type = 'picklist' OR f.code_reference
  UNION ALL
  -- The one field outside the framework that stores a picklist code (D65).
  SELECT 'skill_ontology', 'category', 'picklist', 'skill_category', NULL, 'skill_category'
$$;

REVOKE ALL ON FUNCTION public.picklist_field_bindings() FROM PUBLIC, anon, authenticated, service_role, prisma_app;

COMMENT ON FUNCTION public.picklist_field_bindings() IS
  'D65/D66 (PR 5e): every field that stores a code, read from the registry (mdf_fields: picklist fields and code references) plus skill_ontology.category; target_kind picklist or object.';

-- The rows did not change: the 13 of 20261216000400, both ways.
DO $$
DECLARE
  v_diff text;
BEGIN
  WITH frozen (table_name, column_name, target_kind, picklist_code, object_code, legacy_picklist_code) AS (
    VALUES
      ('ec_personal_information', 'gender',         'picklist', 'gender',         NULL,           'gender'),
      ('ec_personal_information', 'marital_status', 'picklist', 'marital_status', NULL,           'marital_status'),
      ('ec_personal_information', 'nationality',    'picklist', 'country',        NULL,           'nationality_legacy'),
      ('ec_personal_information', 'country',        'picklist', 'country',        NULL,           'country'),
      ('ec_personal_information', 'event_reason',   'object',   NULL,             'event_reason', NULL),
      ('ec_job_information',      'event_reason',   'object',   NULL,             'event_reason', NULL),
      ('ec_compensation',         'currency',       'picklist', 'currency',       NULL,           'currency'),
      ('ec_compensation',         'pay_group',      'picklist', 'pay_group',      NULL,           'pay_group'),
      ('ec_compensation',         'event_reason',   'object',   NULL,             'event_reason', NULL),
      ('skill_ontology',          'category',       'picklist', 'skill_category', NULL,           'skill_category'),
      ('legal_entities',          'country',        'picklist', 'country',        NULL,           'country'),
      ('locations',               'country',        'picklist', 'country',        NULL,           'country'),
      ('event_reasons',           'event',          'picklist', 'ec_event',       NULL,           NULL)
  ),
  now_rows AS (SELECT * FROM public.picklist_field_bindings()),
  diff AS (
    (SELECT 'missing' AS side, * FROM frozen EXCEPT ALL SELECT 'missing', * FROM now_rows)
    UNION ALL
    (SELECT 'extra' AS side, * FROM now_rows EXCEPT ALL SELECT 'extra', * FROM frozen)
  )
  SELECT string_agg(side || ' ' || table_name || '.' || column_name, '; ') INTO v_diff FROM diff;
  IF v_diff IS NOT NULL THEN
    RAISE EXCEPTION 'D66: picklist_field_bindings() changed: %', v_diff;
  END IF;
END;
$$;

-- The columns the platform's dialog does not capture (see 1.).
UPDATE public.mdf_fields SET base_visible = false
WHERE object_code = 'ec_personal_information'
  AND field_code IN ('date_of_birth', 'national_id', 'tax_id', 'address_line2');

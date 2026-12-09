-- D66 (Phase 11, PR 5b): the framework's registry.
--
-- A contract and a registry over typed tables (decision 2): each object keeps
-- its own table, made by a migration; the registry describes it so one set of
-- screens, Server Actions, CSV, audit and transport serves every object. The
-- registry is global (no tenant_id) and written only by migrations: no app
-- role holds a write privilege on it.
--
-- mdf_objects.kind says what the framework does with an object:
--   foundation: records the tenant edits in «Gestionar datos»; the contract
--               (status, validity window, immutable code, labels per locale,
--               explicit column grants for prisma_app only) and its catalog
--               test apply to this kind only.
--   element:    an employee-data table whose field configuration the tenant
--               publishes (PR 5e); its records are never listed, edited or
--               transported by the framework (D61).
--   registered: typed configuration with its own tables and rules (PR 5f,
--               5g), registered for the hub, the audit and the transport.
-- PR 5b seeds the four foundation objects of the organization; element and
-- registered rows arrive with the PRs that use them.
--
-- mdf_fields lists every column of an object's table that is not part of the
-- contract (id, tenant_id, the code and name columns, status, the validity
-- window and the timestamps). The app reads both tables from a generated file
-- (apps/web/src/lib/mdf/mdf.generated.ts, scripts/gen-mdf-registry.mjs), and an
-- integration test compares them with information_schema in both directions.

CREATE TABLE public.mdf_objects (
  code             text        NOT NULL PRIMARY KEY,
  kind             text        NOT NULL,
  table_name       text        NOT NULL UNIQUE,
  labels_table     text        UNIQUE,
  code_column      text,
  name_column      text,
  module           public.tenant_module NOT NULL,
  rbp_key          text,
  rbp_action       public.rbp_action,
  effective_dating text,
  transportable    boolean     NOT NULL DEFAULT false,
  label_key        text        NOT NULL,
  sort_order       integer     NOT NULL,
  CONSTRAINT mdf_objects_code_format CHECK (code ~ '^[a-z][a-z0-9_]{1,62}$'),
  CONSTRAINT mdf_objects_kind_check CHECK (kind IN ('foundation', 'element', 'registered')),
  CONSTRAINT mdf_objects_dating_check CHECK (effective_dating IN ('none', 'window')),
  CONSTRAINT mdf_objects_table_format CHECK (table_name ~ '^[a-z][a-z0-9_]{1,62}$'),
  CONSTRAINT mdf_objects_labels_format CHECK (labels_table ~ '^[a-z][a-z0-9_]{1,62}$'),
  CONSTRAINT mdf_objects_label_key_format CHECK (label_key ~ '^[a-z][a-z0-9_]{1,62}$'),
  CONSTRAINT mdf_objects_rbp_fkey FOREIGN KEY (rbp_key, rbp_action)
    REFERENCES public.rbp_permission_catalog(key, action),
  CONSTRAINT mdf_objects_rbp_pair CHECK ((rbp_key IS NULL) = (rbp_action IS NULL)),
  -- The contract: a foundation object has everything the framework needs to
  -- list, write, label and transport its records.
  CONSTRAINT mdf_objects_foundation_shape CHECK (
    kind <> 'foundation' OR (
      labels_table IS NOT NULL AND code_column IS NOT NULL AND name_column IS NOT NULL
      AND rbp_key IS NOT NULL AND rbp_action = 'edit' AND effective_dating IS NOT NULL
    )
  ),
  -- An element holds employee data: never transported, no code, no labels (D61).
  CONSTRAINT mdf_objects_element_shape CHECK (
    kind <> 'element' OR (
      NOT transportable AND labels_table IS NULL AND code_column IS NULL AND name_column IS NULL
    )
  )
);

CREATE TABLE public.mdf_fields (
  object_code     text    NOT NULL REFERENCES public.mdf_objects(code),
  field_code      text    NOT NULL,
  column_name     text    NOT NULL,
  data_type       text    NOT NULL,
  base_required   boolean NOT NULL,
  updatable       boolean NOT NULL,
  sensitive       boolean NOT NULL DEFAULT false,
  picklist_code   text,
  ref_object_code text    REFERENCES public.mdf_objects(code),
  min_length      integer,
  max_length      integer,
  text_format     text,
  sort_order      integer NOT NULL,
  PRIMARY KEY (object_code, field_code),
  CONSTRAINT mdf_fields_column_key UNIQUE (object_code, column_name),
  CONSTRAINT mdf_fields_code_format CHECK (field_code ~ '^[a-z][a-z0-9_]{1,62}$'),
  CONSTRAINT mdf_fields_column_format CHECK (column_name ~ '^[a-z][a-z0-9_]{1,62}$'),
  CONSTRAINT mdf_fields_type_check CHECK (
    data_type IN ('text', 'integer', 'decimal', 'boolean', 'date', 'picklist', 'object', 'translatable')
  ),
  CONSTRAINT mdf_fields_picklist_pair CHECK ((data_type = 'picklist') = (picklist_code IS NOT NULL)),
  CONSTRAINT mdf_fields_object_pair CHECK ((data_type = 'object') = (ref_object_code IS NOT NULL)),
  CONSTRAINT mdf_fields_picklist_format CHECK (picklist_code ~ '^[a-z][a-z0-9_]{1,62}$'),
  CONSTRAINT mdf_fields_length_text CHECK (
    data_type = 'text' OR (min_length IS NULL AND max_length IS NULL AND text_format IS NULL)
  ),
  CONSTRAINT mdf_fields_length_bounds CHECK (
    (min_length IS NULL OR min_length >= 0)
    AND (max_length IS NULL OR max_length >= 1)
    AND (min_length IS NULL OR max_length IS NULL OR min_length <= max_length)
  ),
  CONSTRAINT mdf_fields_text_format CHECK (text_format IN ('iana_timezone'))
);

CREATE INDEX idx_mdf_objects_rbp ON public.mdf_objects (rbp_key, rbp_action);
CREATE INDEX idx_mdf_fields_ref_object ON public.mdf_fields (ref_object_code);

COMMENT ON TABLE public.mdf_objects IS
  'D66: the framework''s objects (foundation, element, registered); global, written only by migrations.';
COMMENT ON TABLE public.mdf_fields IS
  'D66: the fields of each framework object (every column of its table outside the contract); global, written only by migrations.';

ALTER TABLE public.mdf_objects ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.mdf_objects FORCE ROW LEVEL SECURITY;
ALTER TABLE public.mdf_fields ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.mdf_fields FORCE ROW LEVEL SECURITY;

REVOKE ALL ON public.mdf_objects FROM PUBLIC, anon, authenticated, service_role, prisma_app;
REVOKE ALL ON public.mdf_fields FROM PUBLIC, anon, authenticated, service_role, prisma_app;
GRANT SELECT ON public.mdf_objects, public.mdf_fields TO authenticated, prisma_app, service_role;

CREATE POLICY mdf_objects_select ON public.mdf_objects FOR SELECT TO authenticated, prisma_app USING (true);
CREATE POLICY mdf_fields_select ON public.mdf_fields FOR SELECT TO authenticated, prisma_app USING (true);

-- ─── The organization's objects (PR 5b) ────────────────────────────────────
-- Module ec: EC is never turned off (D64), so these objects are never gated
-- (decision 21). Key ec.manage_org_structure, edit (question 6).

INSERT INTO public.mdf_objects
  (code, kind, table_name, labels_table, code_column, name_column, module, rbp_key, rbp_action,
   effective_dating, transportable, label_key, sort_order)
VALUES
  ('legal_entity',  'foundation', 'legal_entities', 'legal_entity_labels',  'code', 'name', 'ec',
   'ec.manage_org_structure', 'edit', 'window', true, 'legal_entity',  10),
  ('business_unit', 'foundation', 'business_units', 'business_unit_labels', 'code', 'name', 'ec',
   'ec.manage_org_structure', 'edit', 'window', true, 'business_unit', 20),
  ('location',      'foundation', 'locations',      'location_labels',      'code', 'name', 'ec',
   'ec.manage_org_structure', 'edit', 'window', true, 'location',      30),
  ('department',    'foundation', 'departments',    'department_labels',    'code', 'name', 'ec',
   'ec.manage_org_structure', 'edit', 'window', true, 'department',    40);

INSERT INTO public.mdf_fields
  (object_code, field_code, column_name, data_type, base_required, updatable, sensitive,
   picklist_code, ref_object_code, min_length, max_length, text_format, sort_order)
VALUES
  ('legal_entity',  'country',       'country',          'picklist', true,  true, false, 'country', NULL,            NULL, NULL, NULL,            10),
  ('legal_entity',  'rfc',           'rfc',              'text',     false, true, false, NULL,      NULL,            12,   13,   NULL,            20),
  ('business_unit', 'legal_entity',  'legal_entity_id',  'object',   true,  true, false, NULL,      'legal_entity',  NULL, NULL, NULL,            10),
  ('location',      'address',       'address',          'text',     false, true, false, NULL,      NULL,            NULL, 300,  NULL,            10),
  ('location',      'city',          'city',             'text',     false, true, false, NULL,      NULL,            NULL, 120,  NULL,            20),
  ('location',      'state',         'state',            'text',     false, true, false, NULL,      NULL,            NULL, 120,  NULL,            30),
  ('location',      'country',       'country',          'picklist', true,  true, false, 'country', NULL,            NULL, NULL, NULL,            40),
  ('location',      'postal_code',   'postal_code',      'text',     false, true, false, NULL,      NULL,            NULL, 10,   NULL,            50),
  ('location',      'timezone',      'timezone',         'text',     true,  true, false, NULL,      NULL,            NULL, 64,   'iana_timezone', 60),
  ('department',    'parent',        'parent_id',        'object',   false, true, false, NULL,      'department',    NULL, NULL, NULL,            10),
  ('department',    'legal_entity',  'legal_entity_id',  'object',   false, true, false, NULL,      'legal_entity',  NULL, NULL, NULL,            20),
  ('department',    'business_unit', 'business_unit_id', 'object',   false, true, false, NULL,      'business_unit', NULL, NULL, NULL,            30),
  ('department',    'location',      'location_id',      'object',   false, true, false, NULL,      'location',      NULL, NULL, NULL,            40),
  ('department',    'cost_center',   'cost_center',      'text',     false, true, false, NULL,      NULL,            NULL, 64,   NULL,            50);

-- D63, Phase 11 PR 2a: the permission catalog.
--
-- One global row per (key, action) a role may hold, as SuccessFactors lists
-- its permissions in Manage Permission Roles: the module, the category (user
-- or administrator), whether the key opens a tool of the Admin Center hub
-- (D62) and whether it exposes another person's personal data. Written only
-- by migrations, so a new key, above all an administrator key, is a reviewed
-- change. role_permissions (permission_key, action) gets an FK to it, covered
-- by idx_role_permissions_pkey_action. The catalog is not joined on the
-- evaluation path (rbp_has_permission, rbp_context, rbp_user_ids).
--
-- module is the key's prefix where a tenant may rent it (PERMISSION_MODULE_MAP
-- in apps/web/src/lib/authz/can.ts and rbp_module_active), and «platform» for
-- the keys that are always on (admin_center, admin, arco).
--
-- category and sensitive follow D63's rule: every key that edits HR data or
-- configuration is admin; a user key that reads another person's personal
-- data or edits another person's record is sensitive. The labels live in
-- apps/web/src/lib/i18n/es-MX.ts (messages.rbp.permissions);
-- rbp-permission-catalog.test.ts checks that each row has one and each label
-- a row.

CREATE TABLE public.rbp_permission_catalog (
  key                   text NOT NULL,
  action                public.rbp_action NOT NULL,
  module                text NOT NULL,
  category              text NOT NULL,
  requires_admin_center boolean NOT NULL DEFAULT false,
  sensitive             boolean NOT NULL DEFAULT false,
  deprecated            boolean NOT NULL DEFAULT false,
  PRIMARY KEY (key, action),
  CONSTRAINT rbp_permission_catalog_key_shape CHECK (key ~ '^[a-z][a-z_]*\.[a-z][a-z_]*$'),
  CONSTRAINT rbp_permission_catalog_module CHECK (module IN ('platform', 'ec', 'pmgm', 'tih', 'lms', 'sdm')),
  CONSTRAINT rbp_permission_catalog_category CHECK (category IN ('user', 'admin')),
  -- A hub tool is an administrator's tool.
  CONSTRAINT rbp_permission_catalog_hub_is_admin CHECK (NOT requires_admin_center OR category = 'admin')
);

INSERT INTO public.rbp_permission_catalog (key, action, module, category, requires_admin_center, sensitive) VALUES
  -- Administrator, opens a hub tool (D62's registry; the last two are PR 2b's tools).
  ('admin.manage_config',            'edit', 'platform', 'admin', true,  false),
  ('admin.manage_roles',             'edit', 'platform', 'admin', true,  false),
  ('admin.view_audit_logs',          'view', 'platform', 'admin', true,  false),
  ('arco.manage',                    'view', 'platform', 'admin', true,  false),
  ('admin.manage_permission_groups', 'edit', 'platform', 'admin', true,  false),
  ('admin.view_user_permissions',    'view', 'platform', 'admin', true,  false),
  -- Administrator.
  ('admin_center.access',            'view', 'platform', 'admin', false, false),
  ('admin.manage_billing',           'edit', 'platform', 'admin', false, false),
  ('admin.manage_tenant',            'edit', 'platform', 'admin', false, false),
  ('ec.manage_compensation',         'edit', 'ec',       'admin', false, false),
  ('ec.manage_employees',            'view', 'ec',       'admin', false, false),
  ('ec.manage_employees',            'edit', 'ec',       'admin', false, false),
  ('ec.manage_org_structure',        'edit', 'ec',       'admin', false, false),
  ('ec.manage_positions',            'edit', 'ec',       'admin', false, false),
  ('pmgm.manage_goal_plans',         'edit', 'pmgm',     'admin', false, false),
  ('sdm.manage_succession',          'edit', 'sdm',      'admin', false, false),
  ('tih.ontology',                   'edit', 'tih',      'admin', false, false),
  ('tih.job_requirements',           'edit', 'tih',      'admin', false, false),
  -- User, sensitive: another person's personal data or record.
  ('ec.view_compensation',           'view', 'ec',       'user',  false, true),
  ('ec.view_team_profiles',          'view', 'ec',       'user',  false, true),
  ('pmgm.view_team_feedback',        'view', 'pmgm',     'user',  false, true),
  ('pmgm.manage_team_goals',         'edit', 'pmgm',     'user',  false, true),
  ('tih.manager_assessment',         'edit', 'tih',      'user',  false, true),
  ('sdm.nominate_successors',        'edit', 'sdm',      'user',  false, true),
  ('tih.employee_skills',            'edit', 'tih',      'user',  false, true),
  -- User.
  ('ec.view_org_chart',              'view', 'ec',       'user',  false, false),
  ('ec.view_own_profile',            'view', 'ec',       'user',  false, false),
  ('lms.access',                     'view', 'lms',      'user',  false, false),
  ('pmgm.give_feedback',             'edit', 'pmgm',     'user',  false, false),
  ('pmgm.view_own_goals',            'view', 'pmgm',     'user',  false, false),
  ('pmgm.view_own_goals',            'edit', 'pmgm',     'user',  false, false),
  ('tih.employee_skills',            'view', 'tih',      'user',  false, false),
  ('tih.job_requirements',           'view', 'tih',      'user',  false, false),
  ('tih.ontology',                   'view', 'tih',      'user',  false, false);

-- Every row of role_permissions, soft-deleted ones included, must name a pair
-- of the catalog before the FK; the legacy keys were rewritten by
-- 20261207000400. Anything else is refused here by name, for a human to map.
DO $$
DECLARE
  v_missing text;
BEGIN
  SELECT string_agg(DISTINCT rp.permission_key || ':' || rp.action::text, ', ')
  INTO v_missing
  FROM public.role_permissions rp
  WHERE NOT EXISTS (
    SELECT 1 FROM public.rbp_permission_catalog c WHERE c.key = rp.permission_key AND c.action = rp.action);
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION 'D63: role_permissions holds pairs the catalog does not list: %', v_missing;
  END IF;
END;
$$;

ALTER TABLE public.role_permissions
  ADD CONSTRAINT role_permissions_catalog_fkey FOREIGN KEY (permission_key, action)
  REFERENCES public.rbp_permission_catalog (key, action);

ALTER TABLE public.rbp_permission_catalog ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.rbp_permission_catalog FORCE ROW LEVEL SECURITY;

-- Global and public to anyone signed in: it names permissions, not who holds them.
CREATE POLICY rbp_permission_catalog_select ON public.rbp_permission_catalog
  FOR SELECT TO authenticated
  USING (true);
-- No INSERT, UPDATE or DELETE policy and no write privilege: only migrations write it.

REVOKE ALL ON public.rbp_permission_catalog FROM PUBLIC, anon, authenticated, service_role, prisma_app;
GRANT SELECT ON public.rbp_permission_catalog TO authenticated, prisma_app;

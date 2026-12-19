// D63, Phase 11 PR 2a: the permission catalog as the app reads it, the same
// rows as public.rbp_permission_catalog (20261207000500); an integration test
// (rbp-permission-catalog.test.ts) fails if they ever differ. The role editor
// groups by category and module from here, and the Server Actions check every
// key and action against it before the foreign key does (zod against the
// catalog, D63).

export type RbpAction = "view" | "edit";
export type RbpModule = "platform" | "ec" | "pmgm" | "tih" | "lms" | "sdm";
export type RbpCategory = "user" | "admin";

export interface CatalogEntry {
  key: string;
  action: RbpAction;
  module: RbpModule;
  category: RbpCategory;
  /** A hub tool's permission: its role must hold admin_center.access too (safeguard 4). */
  requiresAdminCenter: boolean;
  /** Never to «Todos los empleados» with all or same_department (safeguard 2). */
  sensitive: boolean;
}

/** The modules in the order the editor shows them. */
export const RBP_MODULES: readonly RbpModule[] = ["platform", "ec", "pmgm", "tih", "lms", "sdm"];

export const ADMIN_CENTER_ACCESS = { key: "admin_center.access", action: "view" } as const;

export const RBP_CATALOG: readonly CatalogEntry[] = [
  { key: "admin_center.access", action: "view", module: "platform", category: "admin", requiresAdminCenter: false, sensitive: false },
  { key: "admin.manage_billing", action: "edit", module: "platform", category: "admin", requiresAdminCenter: false, sensitive: false },
  { key: "admin.manage_company_settings", action: "view", module: "platform", category: "admin", requiresAdminCenter: true, sensitive: false },
  { key: "admin.manage_company_settings", action: "edit", module: "platform", category: "admin", requiresAdminCenter: true, sensitive: false },
  { key: "admin.manage_config", action: "edit", module: "platform", category: "admin", requiresAdminCenter: true, sensitive: false },
  { key: "admin.manage_login_policy", action: "view", module: "platform", category: "admin", requiresAdminCenter: true, sensitive: false },
  { key: "admin.manage_login_policy", action: "edit", module: "platform", category: "admin", requiresAdminCenter: true, sensitive: false },
  { key: "admin.manage_modules", action: "view", module: "platform", category: "admin", requiresAdminCenter: true, sensitive: false },
  { key: "admin.manage_modules", action: "edit", module: "platform", category: "admin", requiresAdminCenter: true, sensitive: false },
  { key: "admin.manage_notifications", action: "view", module: "platform", category: "admin", requiresAdminCenter: true, sensitive: false },
  { key: "admin.manage_notifications", action: "edit", module: "platform", category: "admin", requiresAdminCenter: true, sensitive: false },
  { key: "admin.manage_object_config", action: "view", module: "platform", category: "admin", requiresAdminCenter: true, sensitive: false },
  { key: "admin.manage_object_config", action: "edit", module: "platform", category: "admin", requiresAdminCenter: true, sensitive: false },
  { key: "admin.manage_picklists", action: "view", module: "platform", category: "admin", requiresAdminCenter: true, sensitive: false },
  { key: "admin.manage_picklists", action: "edit", module: "platform", category: "admin", requiresAdminCenter: true, sensitive: false },
  { key: "admin.manage_permission_groups", action: "edit", module: "platform", category: "admin", requiresAdminCenter: true, sensitive: false },
  { key: "admin.manage_roles", action: "edit", module: "platform", category: "admin", requiresAdminCenter: true, sensitive: false },
  // PR 7c (D18): «Tema» opens without the rest of the Admin Center (answer 10 of PR 7), so not requiresAdminCenter.
  { key: "admin.manage_theme", action: "view", module: "platform", category: "admin", requiresAdminCenter: false, sensitive: false },
  { key: "admin.manage_theme", action: "edit", module: "platform", category: "admin", requiresAdminCenter: false, sensitive: false },
  { key: "admin.manage_tenant", action: "edit", module: "platform", category: "admin", requiresAdminCenter: false, sensitive: false },
  { key: "admin.manage_user_accounts", action: "view", module: "platform", category: "admin", requiresAdminCenter: true, sensitive: true },
  { key: "admin.manage_user_accounts", action: "edit", module: "platform", category: "admin", requiresAdminCenter: true, sensitive: true },
  { key: "admin.reset_user_access", action: "view", module: "platform", category: "admin", requiresAdminCenter: true, sensitive: true },
  { key: "admin.reset_user_access", action: "edit", module: "platform", category: "admin", requiresAdminCenter: true, sensitive: true },
  { key: "admin.manage_workflows", action: "view", module: "platform", category: "admin", requiresAdminCenter: true, sensitive: false },
  { key: "admin.manage_workflows", action: "edit", module: "platform", category: "admin", requiresAdminCenter: true, sensitive: false },
  { key: "admin.view_audit_logs", action: "view", module: "platform", category: "admin", requiresAdminCenter: true, sensitive: false },
  { key: "admin.view_user_permissions", action: "view", module: "platform", category: "admin", requiresAdminCenter: true, sensitive: false },
  { key: "arco.manage", action: "view", module: "platform", category: "admin", requiresAdminCenter: true, sensitive: false },
  { key: "ec.manage_compensation", action: "edit", module: "ec", category: "admin", requiresAdminCenter: false, sensitive: false },
  { key: "ec.manage_employees", action: "view", module: "ec", category: "admin", requiresAdminCenter: false, sensitive: false },
  { key: "ec.manage_employees", action: "edit", module: "ec", category: "admin", requiresAdminCenter: false, sensitive: false },
  { key: "ec.manage_event_reasons", action: "view", module: "ec", category: "admin", requiresAdminCenter: true, sensitive: false },
  { key: "ec.manage_event_reasons", action: "edit", module: "ec", category: "admin", requiresAdminCenter: true, sensitive: false },
  { key: "ec.manage_job_structure", action: "view", module: "ec", category: "admin", requiresAdminCenter: true, sensitive: false },
  { key: "ec.manage_job_structure", action: "edit", module: "ec", category: "admin", requiresAdminCenter: true, sensitive: false },
  { key: "ec.manage_org_structure", action: "edit", module: "ec", category: "admin", requiresAdminCenter: true, sensitive: false },
  { key: "ec.manage_positions", action: "edit", module: "ec", category: "admin", requiresAdminCenter: false, sensitive: false },
  { key: "ec.view_compensation", action: "view", module: "ec", category: "user", requiresAdminCenter: false, sensitive: true },
  { key: "ec.view_org_chart", action: "view", module: "ec", category: "user", requiresAdminCenter: false, sensitive: false },
  { key: "ec.view_own_profile", action: "view", module: "ec", category: "user", requiresAdminCenter: false, sensitive: false },
  { key: "ec.view_team_profiles", action: "view", module: "ec", category: "user", requiresAdminCenter: false, sensitive: true },
  { key: "lms.access", action: "view", module: "lms", category: "user", requiresAdminCenter: false, sensitive: false },
  { key: "pmgm.give_feedback", action: "edit", module: "pmgm", category: "user", requiresAdminCenter: false, sensitive: false },
  { key: "pmgm.manage_goal_plans", action: "edit", module: "pmgm", category: "admin", requiresAdminCenter: false, sensitive: false },
  { key: "pmgm.manage_team_goals", action: "edit", module: "pmgm", category: "user", requiresAdminCenter: false, sensitive: true },
  { key: "pmgm.view_own_goals", action: "view", module: "pmgm", category: "user", requiresAdminCenter: false, sensitive: false },
  { key: "pmgm.view_own_goals", action: "edit", module: "pmgm", category: "user", requiresAdminCenter: false, sensitive: false },
  { key: "pmgm.view_team_feedback", action: "view", module: "pmgm", category: "user", requiresAdminCenter: false, sensitive: true },
  { key: "sdm.manage_succession", action: "edit", module: "sdm", category: "admin", requiresAdminCenter: false, sensitive: false },
  { key: "sdm.nominate_successors", action: "edit", module: "sdm", category: "user", requiresAdminCenter: false, sensitive: true },
  { key: "tih.employee_skills", action: "view", module: "tih", category: "user", requiresAdminCenter: false, sensitive: false },
  { key: "tih.employee_skills", action: "edit", module: "tih", category: "user", requiresAdminCenter: false, sensitive: true },
  { key: "tih.job_requirements", action: "view", module: "tih", category: "user", requiresAdminCenter: false, sensitive: false },
  { key: "tih.job_requirements", action: "edit", module: "tih", category: "admin", requiresAdminCenter: false, sensitive: false },
  { key: "tih.manager_assessment", action: "edit", module: "tih", category: "user", requiresAdminCenter: false, sensitive: true },
  { key: "tih.ontology", action: "view", module: "tih", category: "user", requiresAdminCenter: false, sensitive: false },
  { key: "tih.ontology", action: "edit", module: "tih", category: "admin", requiresAdminCenter: false, sensitive: false },
];

/** "key:action", the catalog's primary key as one string. */
export const pairId = (pair: { key: string; action: string }): string => `${pair.key}:${pair.action}`;

const BY_ID = new Map(RBP_CATALOG.map((entry) => [pairId(entry), entry]));

/** The catalog row of a pair, or undefined when the catalog does not list it. */
export function catalogEntry(key: string, action: string): CatalogEntry | undefined {
  return BY_ID.get(`${key}:${action}`);
}

// D62 (Phase 11, PR 1): the Admin Center's tools, as SuccessFactors' Admin
// Center lists them: each with its section, its module, its route and the RBP
// permission it needs. Plain data, read on the server; client components take
// only its types and the views it makes (toToolView). Who may use a tool is
// decided on the server (lib/admin-center/access.ts), and each tool's page
// still checks its own permission (D41: the list never acts as the guard;
// __tests__/admin-center/tools.test.ts proves the page and the registry agree).
//
// A tool's id is stable and never renamed: favorites keep it
// (admin_tool_favorites.tool_id).
import { z } from "zod";
import { messages } from "@/lib/i18n/es-MX";
import type { RbpAction } from "@/lib/authz/can";
// The hub's groups live in a module without imports, so the hub's client component takes them without this one.
import { ADMIN_SECTIONS, type AdminSection } from "./sections";

export { ADMIN_SECTIONS, type AdminSection };

/**
 * The module a tool belongs to, for the tenant's active modules (PR 3). The
 * platform's tools belong to no rented module and are always there.
 */
export type AdminModule = "platform" | "workflows" | "notifications";

export const ADMIN_TOOL_IDS = [
  "rate-limits",
  "company-settings",
  "modules",
  "picklists",
  "manage-data",
  "configure-objects",
  "theme",
  "manage-roles",
  "manage-groups",
  "user-permissions",
  "audit-log",
  "login-policy",
  "user-accounts",
  "arco",
  "workflows",
  "notification-defaults",
] as const;
export type AdminToolId = (typeof ADMIN_TOOL_IDS)[number];
export const adminToolIdSchema = z.enum(ADMIN_TOOL_IDS);

export interface AdminToolPermission {
  key: string;
  action: RbpAction;
  /**
   * D64: the key's edit level also opens the tool (view sees it, edit acts in
   * it), for a key whose seeded roles hold edit only (admin.manage_modules).
   */
  orEdit?: true;
  /**
   * D66 (PR 5c): other permissions that open the tool as well, each on its
   * own (any one is enough): «Gestionar datos» lists each object to whoever
   * holds that object's key.
   */
  alternatives?: readonly Omit<AdminToolPermission, "alternatives">[];
}

/** Every permission that opens a tool: its own, then its alternatives (D66, PR 5c). */
export function toolPermissions(permission: AdminToolPermission): Omit<AdminToolPermission, "alternatives">[] {
  const { alternatives = [], ...own } = permission;
  return [own, ...alternatives];
}

export interface AdminTool {
  id: AdminToolId;
  name: string;
  description: string;
  /** Other words a person may type for it, in es-MX. */
  synonyms: readonly string[];
  section: AdminSection;
  module: AdminModule;
  href: string;
  permission: AdminToolPermission;
  /**
   * D18 (PR 7c): the tool opens with its own permission alone, without
   * admin_center.access: whoever holds only admin.manage_theme enters the
   * Admin Center and sees only this tool (the user's answer 5). Its key is
   * one the catalog marks requiresAdminCenter false.
   */
  withoutAdminCenter?: true;
}

const t = messages.adminCenter.tools;

function tool(
  id: AdminToolId,
  section: AdminSection,
  module: AdminModule,
  href: string,
  permission: AdminToolPermission,
  options: { withoutAdminCenter?: true } = {},
): AdminTool {
  const { name, description, synonyms } = t[id];
  return { id, name, description, synonyms, section, module, href, permission, ...options };
}

const CONFIG: AdminToolPermission = { key: "admin.manage_config", action: "edit" };

export const ADMIN_TOOLS: readonly AdminTool[] = [
  tool("rate-limits", "plataforma", "platform", "/admin-center/rate-limits", CONFIG),
  // D68 (PR 6a): the tenant's time zone and language. View reads them; edit saves them.
  tool("company-settings", "plataforma", "platform", "/admin-center/company-settings", {
    key: "admin.manage_company_settings",
    action: "view",
    orEdit: true,
  }),
  tool("modules", "plataforma", "platform", "/admin-center/modules", { key: "admin.manage_modules", action: "view", orEdit: true }),
  tool("picklists", "plataforma", "platform", "/admin-center/picklists", { key: "admin.manage_picklists", action: "view", orEdit: true }),
  // D66 (PR 5b): the organization's foundation objects. The tool is the platform's (its configuration stays editable with
  // the EC module off, D66 question 21); the database refuses writes to the records while the module is off.
  // PR 5c: the event reasons have their own key; it opens the tool too, which then lists that object only.
  // PR 5d: so does the job structures' key, for the job family, job role and job classification.
  tool("manage-data", "plataforma", "platform", "/admin-center/manage-data", {
    key: "ec.manage_org_structure",
    action: "edit",
    alternatives: [
      { key: "ec.manage_event_reasons", action: "view", orEdit: true },
      { key: "ec.manage_job_structure", action: "view", orEdit: true },
    ],
  }),
  // D66 (PR 5e): «Configurar objetos» and «Configurar Employee Central», one tool: the field configuration of the
  // foundation objects and the EC elements. View reads it (drafts included); edit drafts and publishes.
  tool("configure-objects", "plataforma", "platform", "/admin-center/configure-objects", {
    key: "admin.manage_object_config",
    action: "view",
    orEdit: true,
  }),
  // D18 (PR 7c): the tenant's theme versions. View reads them; edit saves the draft, publishes, restores and goes
  // back to Clean. The key opens the tool without admin_center.access.
  tool(
    "theme",
    "plataforma",
    "platform",
    "/admin-center/theme",
    { key: "admin.manage_theme", action: "view", orEdit: true },
    { withoutAdminCenter: true },
  ),
  tool("manage-roles", "seguridad", "platform", "/admin-center/manage-roles", { key: "admin.manage_roles", action: "edit" }),
  tool("manage-groups", "seguridad", "platform", "/admin-center/manage-groups", { key: "admin.manage_permission_groups", action: "edit" }),
  tool("user-permissions", "seguridad", "platform", "/admin-center/user-permissions", {
    key: "admin.view_user_permissions",
    action: "view",
  }),
  tool("audit-log", "seguridad", "platform", "/admin-center/audit-log", { key: "admin.view_audit_logs", action: "view" }),
  // D68 (PR 6b-3): the tenant's password rules and who must use MFA. View reads them; edit saves them and asks
  // everyone to change their password.
  tool("login-policy", "seguridad", "platform", "/admin-center/login-policy", {
    key: "admin.manage_login_policy",
    action: "view",
    orEdit: true,
  }),
  // D68 (PR 6d-1): the accounts locked after failed sign-ins. View lists them; edit unlocks them. PR 6e-1: HR's reset
  // lives on the same page under its own key, admin.reset_user_access, which opens the tool on its own.
  tool("user-accounts", "seguridad", "platform", "/admin-center/user-accounts", {
    key: "admin.manage_user_accounts",
    action: "view",
    orEdit: true,
    alternatives: [{ key: "admin.reset_user_access", action: "view", orEdit: true }],
  }),
  tool("arco", "proteccion-datos", "platform", "/admin-center/arco", { key: "arco.manage", action: "view" }),
  // D66 (PR 5f): admin.manage_config split. View reads the workflow configuration; edit writes it and reassigns a
  // stalled step. The notification defaults keep their level (edit) under their own key.
  tool("workflows", "workflows", "workflows", "/admin-center/workflows", { key: "admin.manage_workflows", action: "view", orEdit: true }),
  // D66 (PR 5g): the notices' texts and the company's defaults. View reads both; edit changes them.
  tool("notification-defaults", "notificaciones", "notifications", "/admin-center/notifications", {
    key: "admin.manage_notifications",
    action: "view",
    orEdit: true,
  }),
];

/** What crosses to the browser: no permission, nothing the page does not show. */
export type AdminToolView = Pick<AdminTool, "id" | "name" | "description" | "synonyms" | "section" | "href">;

export function toToolView({ id, name, description, synonyms, section, href }: AdminTool): AdminToolView {
  return { id, name, description, synonyms, section, href };
}

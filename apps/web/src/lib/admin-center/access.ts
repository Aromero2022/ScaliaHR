// D62 (Phase 11, PR 1): which Admin Center tools a person may use. The hub, its
// search, the favorites and ⌘K all list tools through usableAdminTools, so they
// show the same ones. It only decides what is listed: each tool's page checks
// its own permission on the server (D41), and __tests__/admin-center/tools.test.ts proves
// that each page asks for the registry's permission.
import "server-only";
import { canMany } from "@/lib/authz/can";
import { ADMIN_TOOLS, type AdminModule, type AdminTool } from "./tools";

const ALL_MODULES: ReadonlySet<AdminModule> = new Set<AdminModule>(["platform", "workflows", "notifications"]);

/**
 * The extension point for the tenant's active modules (D61, PR 3). Until PR 3
 * every module counts as active; PR 3 reads the tenant's effective value here
 * (license and switch, the same that can() and RLS read). The platform's tools
 * are always active.
 */
export async function activeAdminModules(_tenantId: string): Promise<ReadonlySet<AdminModule>> {
  return ALL_MODULES;
}

/**
 * The tools the person may use, in the registry's order: the Admin Center's
 * own permission (admin_center.access, the layout's gate), each tool's
 * permission with its action, and the tool's module active. canMany takes one
 * action at a time; both calls read the same per-request permission context.
 */
export async function usableAdminTools(userId: string, tenantId: string): Promise<AdminTool[]> {
  const keysFor = (action: "view" | "edit") => [
    ...new Set(ADMIN_TOOLS.filter((tool) => tool.permission.action === action).map((tool) => tool.permission.key)),
  ];
  const [view, edit, modules] = await Promise.all([
    canMany(userId, ["admin_center.access", ...keysFor("view")], "view"),
    canMany(userId, keysFor("edit"), "edit"),
    activeAdminModules(tenantId),
  ]);
  if (!view.get("admin_center.access")?.allowed) return [];
  return ADMIN_TOOLS.filter((tool) => {
    const granted = (tool.permission.action === "view" ? view : edit).get(tool.permission.key)?.allowed === true;
    return granted && modules.has(tool.module);
  });
}

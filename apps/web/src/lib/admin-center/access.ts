// D62 (Phase 11, PR 1): which Admin Center tools a person may use. The hub, its
// search, the favorites and ⌘K all list tools through usableAdminTools, so they
// show the same ones. It only decides what is listed: each tool's page checks
// its own permission on the server (D41), and __tests__/admin-center/tools.test.ts proves
// that each page asks for the registry's permission.
import "server-only";
import { canMany } from "@/lib/authz/can";
import { getModuleFlags } from "@/lib/tenant/get-module-flags";
import type { ModuleFlagKey } from "@/lib/tenant/module-flags";
import { ADMIN_TOOLS, toolPermissions, type AdminModule, type AdminTool } from "./tools";

/**
 * D64 (PR 3b): the tenant's flag each hub module follows, or null for a module
 * that is always there. Today none follows one: platform, workflows and
 * notifications are no module the tenant switches. A module of the twelve that
 * gets Admin Center tools adds its flag here.
 */
const MODULE_FLAG: Readonly<Record<AdminModule, ModuleFlagKey | null>> = {
  platform: null,
  workflows: null,
  notifications: null,
};

/**
 * The hub modules active for the tenant (D61, D64): each one that follows a
 * flag only while the tenant's effective value is on (license and switch, the
 * value can() and RLS read); the others always.
 */
export async function activeAdminModules(tenantId: string): Promise<ReadonlySet<AdminModule>> {
  const modules = Object.keys(MODULE_FLAG) as AdminModule[];
  // The flags are read only when a hub module follows one (none does today).
  if (modules.every((m) => MODULE_FLAG[m] === null)) return new Set(modules);
  const flags = await getModuleFlags(tenantId);
  return new Set(
    modules.filter((m) => {
      const flag = MODULE_FLAG[m];
      return flag === null || flags[flag];
    }),
  );
}

/**
 * The tools the person may use, in the registry's order: the Admin Center's
 * own permission (admin_center.access, the layout's gate), each tool's
 * permission with its action, and the tool's module active. A tool marked
 * withoutAdminCenter (D18, PR 7c) needs only its own permission. canMany
 * takes one action at a time; both calls read the same per-request
 * permission context.
 */
export async function usableAdminTools(userId: string, tenantId: string): Promise<AdminTool[]> {
  const permissions = ADMIN_TOOLS.flatMap((tool) => toolPermissions(tool.permission));
  const keysFor = (action: "view" | "edit") => [
    ...new Set(permissions.filter((p) => p.action === action || (action === "edit" && p.orEdit)).map((p) => p.key)),
  ];
  const [view, edit, modules] = await Promise.all([
    canMany(userId, ["admin_center.access", ...keysFor("view")], "view"),
    canMany(userId, keysFor("edit"), "edit"),
    activeAdminModules(tenantId),
  ]);
  const center = view.get("admin_center.access")?.allowed === true;
  return ADMIN_TOOLS.filter((tool) => {
    if (!center && tool.withoutAdminCenter !== true) return false;
    // D66 (PR 5c): any of the tool's permissions opens it.
    const granted = toolPermissions(tool.permission).some(
      ({ key, action, orEdit }) =>
        (action === "view" ? view : edit).get(key)?.allowed === true || (orEdit === true && edit.get(key)?.allowed === true),
    );
    return granted && modules.has(tool.module);
  });
}

/**
 * D18 (PR 7c): whether the person may enter the Admin Center without
 * admin_center.access, for a tool that opens without it (the layout's gate).
 * Only that tool's page then lets them in: every other page asks its own
 * permission (D41), and the hub lists only what usableAdminTools gives.
 */
export async function opensWithoutAdminCenter(userId: string): Promise<boolean> {
  const permissions = ADMIN_TOOLS.filter((tool) => tool.withoutAdminCenter === true).flatMap((tool) => toolPermissions(tool.permission));
  const keys = (action: "view" | "edit") => [
    ...new Set(permissions.filter((p) => p.action === action || (action === "edit" && p.orEdit)).map((p) => p.key)),
  ];
  const [view, edit] = await Promise.all([canMany(userId, keys("view"), "view"), canMany(userId, keys("edit"), "edit")]);
  return [...view.values(), ...edit.values()].some((decision) => decision.allowed === true);
}

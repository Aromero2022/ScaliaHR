import { getModuleFlags } from "./get-module-flags";
import { moduleFlagKey, type TenantModule } from "./module-flags";

/**
 * D64 (PR 3d): whether the module is on in the tenant, as
 * public.module_enabled() answers. Every module page, Server Action and route
 * asks it before can(), and module-guard-coverage.test.ts names each one with
 * its module. tenantId is the one of the verified token (or of the person's own
 * row), never one from the request: this read has no session behind it.
 */
export async function isModuleEnabled(tenantId: string, module: TenantModule): Promise<boolean> {
  const flags = await getModuleFlags(tenantId);
  return flags[moduleFlagKey(module)];
}

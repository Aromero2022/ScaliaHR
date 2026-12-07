import { cache } from "react";
import { prisma } from "@/lib/db/tenant-client";
import { toModuleFlags, type ModuleFlags } from "./module-flags";

// D35, D64 (PR 3c, option A): the module flags are read once per request
// (React's cache(): the layout, the page and the guards of one request share
// the read) and never kept across requests, so a module switched off or on is
// seen by the next request in every web process (D36). Callers pass the tenant
// id of the verified token; public.tenant_module_flags() is for prisma_app only.

async function readModuleFlags(tenantId: string): Promise<ModuleFlags> {
  const rows = await prisma.$queryRaw<Record<string, unknown>[]>`
    SELECT * FROM public.tenant_module_flags(${tenantId}::uuid)`;
  return toModuleFlags(rows[0] ?? null);
}

/** One read per request, shared by the layout, the page and the guards; none across requests. */
export const getModuleFlags = cache((tenantId: string): Promise<ModuleFlags> => readModuleFlags(tenantId));

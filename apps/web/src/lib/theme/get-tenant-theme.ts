import "server-only";
import { cache } from "react";
import { unstable_cache } from "next/cache";
import { prisma } from "@/lib/db/tenant-client";

// D18 (PR 7c): the preset of the tenant's published theme version, read
// through public.tenant_theme(), which only prisma_app can run: the SELECT
// policy of theme_versions is only for the holders of admin.manage_theme, and
// the cached entry is shared by everyone in the tenant, so the read cannot
// depend on the reader's session. Cached per tenant as the time zone is
// (D42, D68 decision 4: at most 60 s across web processes); «Tema»
// revalidates tenantThemeTag(id) in its own process after it publishes,
// restores or goes back to Clean. The tenant id always comes from the
// server: the verified token or the subdomain, never from user input.

/** As TENANT_TIME_ZONE_REVALIDATE_SECONDS (get-tenant-time-zone.ts): under the 60 s bound, with margin. */
export const TENANT_THEME_REVALIDATE_SECONDS = 50;
/** An entry read longer ago than this is not used (unstable_cache serves an expired entry once). */
export const TENANT_THEME_BOUND_MS = 60_000;

export function tenantThemeTag(tenantId: string): string {
  return `tenant:${tenantId}:theme`;
}

/** The published version's preset id as stored, or null when none is published (Clean). getPageTheme validates it. */
export async function readTenantTheme(tenantId: string): Promise<string | null> {
  const rows = await prisma.$queryRaw<{ preset_id: string }[]>`
    SELECT preset_id FROM public.tenant_theme(${tenantId}::uuid)`;
  return rows[0]?.preset_id ?? null;
}

/**
 * One read per request, and one per tenant every TENANT_THEME_REVALIDATE_SECONDS across requests; never an entry
 * read more than TENANT_THEME_BOUND_MS ago.
 */
export const getTenantTheme = cache(async (tenantId: string): Promise<string | null> => {
  const entry = await unstable_cache(
    async () => ({ presetId: await readTenantTheme(tenantId), readAt: Date.now() }),
    ["tenant-theme", tenantId],
    { tags: [tenantThemeTag(tenantId)], revalidate: TENANT_THEME_REVALIDATE_SECONDS },
  )();
  if (!(Date.now() - entry.readAt <= TENANT_THEME_BOUND_MS)) return readTenantTheme(tenantId);
  return entry.presetId;
});

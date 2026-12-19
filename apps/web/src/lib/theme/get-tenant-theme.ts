import "server-only";
import { cache } from "react";
import { unstable_cache } from "next/cache";
import { prisma } from "@/lib/db/tenant-client";
import { tenantThemeTag } from "./theme-tag";

// D18 (PR 7c, 7d): the preset and brand of the tenant's published theme version, read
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

export { tenantThemeTag };

/** The published version as stored: its preset id and, since PR 7d, its brand values (null: the preset's own). */
export interface StoredTheme {
  presetId: string;
  primary: string | null;
  secondary: string | null;
  font: string | null;
}

/** The published version as stored, or null when none is published (Clean). getPageTheme validates it. */
export async function readTenantTheme(tenantId: string): Promise<StoredTheme | null> {
  const rows = await prisma.$queryRaw<
    { preset_id: string; primary_color: string | null; secondary_color: string | null; font_id: string | null }[]
  >`SELECT preset_id, primary_color, secondary_color, font_id FROM public.tenant_theme(${tenantId}::uuid)`;
  const row = rows[0];
  return row ? { presetId: row.preset_id, primary: row.primary_color, secondary: row.secondary_color, font: row.font_id } : null;
}

/**
 * One read per request, and one per tenant every TENANT_THEME_REVALIDATE_SECONDS across requests; never an entry
 * read more than TENANT_THEME_BOUND_MS ago.
 */
export const getTenantTheme = cache(async (tenantId: string): Promise<StoredTheme | null> => {
  const entry = await unstable_cache(
    async () => ({ theme: await readTenantTheme(tenantId), readAt: Date.now() }),
    // v2 (PR 7d): the entry holds the brand values too, so an entry of 7c's shape is never read.
    ["tenant-theme-v2", tenantId],
    { tags: [tenantThemeTag(tenantId)], revalidate: TENANT_THEME_REVALIDATE_SECONDS },
  )();
  if (!(Date.now() - entry.readAt <= TENANT_THEME_BOUND_MS)) return readTenantTheme(tenantId);
  return entry.theme;
});

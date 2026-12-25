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
// PR 7e-2a: the same read carries what the top bar and the tab show, the
// tenant's name, the logos (id, hash and size) and the favicon (id and hash),
// so the bar costs no other query; the files are the published version's, and
// only live ones (tenant_theme joins stored_files).
// PR 7f-2: and Glass's background (id and hash), which tenant_theme gives only
// while the published preset is Glass: a version of another preset may name
// one, and no session is told of it.
// PR 7f-3: and the variant of Glass, under the same condition.

/** As TENANT_TIME_ZONE_REVALIDATE_SECONDS (get-tenant-time-zone.ts): under the 60 s bound, with margin. */
export const TENANT_THEME_REVALIDATE_SECONDS = 50;
/** An entry read longer ago than this is not used (unstable_cache serves an expired entry once). */
export const TENANT_THEME_BOUND_MS = 60_000;

export { tenantThemeTag };

/** A logo the published version names, as stored_files describes it (PR 7e-2a). */
export interface StoredLogo {
  fileId: string;
  sha256: string;
  width: number;
  height: number;
}

/**
 * The published version as stored: its preset id and, since PR 7d, its brand values (null: the preset's own).
 * PR 7e-2a: the tenant's name, the logos and the favicon (null: none).
 * PR 7f-2: Glass's background (null: none, or the published preset is not Glass).
 * PR 7f-3: Glass's variant (null: the published preset is not Glass).
 */
export interface StoredTheme {
  presetId: string;
  primary: string | null;
  secondary: string | null;
  font: string | null;
  tenantName: string;
  logoLight: StoredLogo | null;
  logoDark: StoredLogo | null;
  favicon: { fileId: string; sha256: string } | null;
  glassBackground: { fileId: string; sha256: string } | null;
  glassVariant: string | null;
}

interface TenantThemeRow {
  preset_id: string;
  primary_color: string | null;
  secondary_color: string | null;
  font_id: string | null;
  tenant_name: string;
  logo_light_file_id: string | null;
  logo_light_sha256: string | null;
  logo_light_width: number | null;
  logo_light_height: number | null;
  logo_dark_file_id: string | null;
  logo_dark_sha256: string | null;
  logo_dark_width: number | null;
  logo_dark_height: number | null;
  favicon_file_id: string | null;
  favicon_sha256: string | null;
  glass_background_file_id: string | null;
  glass_background_sha256: string | null;
  glass_variant: string | null;
}

function logoOf(fileId: string | null, sha256: string | null, width: number | null, height: number | null): StoredLogo | null {
  return fileId !== null && sha256 !== null && width !== null && height !== null ? { fileId, sha256, width, height } : null;
}

/** The published version as stored, or null when none is published (Clean). getPageTheme validates it. */
export async function readTenantTheme(tenantId: string): Promise<StoredTheme | null> {
  const rows = await prisma.$queryRaw<TenantThemeRow[]>`
    SELECT preset_id, primary_color, secondary_color, font_id, tenant_name,
           logo_light_file_id::text, logo_light_sha256, logo_light_width, logo_light_height,
           logo_dark_file_id::text, logo_dark_sha256, logo_dark_width, logo_dark_height,
           favicon_file_id::text, favicon_sha256,
           glass_background_file_id::text, glass_background_sha256, glass_variant
    FROM public.tenant_theme(${tenantId}::uuid)`;
  const row = rows[0];
  if (!row) return null;
  return {
    presetId: row.preset_id,
    primary: row.primary_color,
    secondary: row.secondary_color,
    font: row.font_id,
    tenantName: row.tenant_name,
    logoLight: logoOf(row.logo_light_file_id, row.logo_light_sha256, row.logo_light_width, row.logo_light_height),
    logoDark: logoOf(row.logo_dark_file_id, row.logo_dark_sha256, row.logo_dark_width, row.logo_dark_height),
    favicon: row.favicon_file_id !== null && row.favicon_sha256 !== null ? { fileId: row.favicon_file_id, sha256: row.favicon_sha256 } : null,
    glassBackground:
      row.glass_background_file_id !== null && row.glass_background_sha256 !== null
        ? { fileId: row.glass_background_file_id, sha256: row.glass_background_sha256 }
        : null,
    glassVariant: row.glass_variant,
  };
}

/**
 * One read per request, and one per tenant every TENANT_THEME_REVALIDATE_SECONDS across requests; never an entry
 * read more than TENANT_THEME_BOUND_MS ago.
 */
export const getTenantTheme = cache(async (tenantId: string): Promise<StoredTheme | null> => {
  const entry = await unstable_cache(
    async () => ({ theme: await readTenantTheme(tenantId), readAt: Date.now() }),
    // v2 (PR 7d): the entry holds the brand values too, so an entry of 7c's shape is never read.
    // v3 (PR 7e-2a): and the name, the logos and the favicon, so an entry of 7d's shape is never read.
    // v4 (PR 7f-2): and Glass's background, so an entry of 7e-2a's shape is never read.
    // v5 (PR 7f-3): and its variant, so an entry of 7f-2's shape is never read.
    ["tenant-theme-v5", tenantId],
    { tags: [tenantThemeTag(tenantId)], revalidate: TENANT_THEME_REVALIDATE_SECONDS },
  )();
  if (!(Date.now() - entry.readAt <= TENANT_THEME_BOUND_MS)) return readTenantTheme(tenantId);
  return entry.theme;
});

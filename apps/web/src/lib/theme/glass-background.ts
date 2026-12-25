import "server-only";
import { safeError } from "@/lib/errors/safe-error";
import { sessionBrandPath } from "./brand-path";
import { getTenantTheme } from "./get-tenant-theme";

// D18, D40 (Phase 11, PR 7f-2, the user's decisions 7 and 8 of 2026-12-24 and
// their answer 1 on this PR): the image behind Glass's layer, for every
// session of the tenant. It comes from the published version (tenant_theme,
// cached as the theme is) and only while its preset is Glass: tenant_theme
// gives no file otherwise, and the check is made here again. The path is
// /api/brand/<id>/<hash>, as the logos' (cached by its hash, immutable); the
// route asks the database again on every request. Without an image, or when
// the read fails or the row is not as promised (reported with the request id),
// the layer keeps the theme's gradient and the page always renders.

/** The path of the published Glass background, or null: the theme's gradient. */
export async function getGlassBackground(tenantId: string): Promise<string | null> {
  try {
    const theme = await getTenantTheme(tenantId);
    if (theme === null || theme.presetId !== "glass" || theme.glassBackground === null) return null;
    const src = sessionBrandPath(theme.glassBackground.fileId, theme.glassBackground.sha256);
    if (src === null) throw new Error("glass background: the file's id or hash is not as stored_files keeps them");
    return src;
  } catch (error) {
    await safeError("theme.glass_background", error);
    return null;
  }
}

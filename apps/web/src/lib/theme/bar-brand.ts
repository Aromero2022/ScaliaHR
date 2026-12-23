import "server-only";
import { z } from "zod";
import { safeError } from "@/lib/errors/safe-error";
import type { BarBrand, BarLogo } from "./bar-brand-view";
import { sessionBrandPath } from "./brand-path";
import { getTenantTheme, type StoredLogo } from "./get-tenant-theme";

// D18 (Phase 11, PR 7e-2a, the user's answers 2 and 3 of PR 7e-2): the logo
// of the top bar, for every session of the tenant. It comes from the
// published version (tenant_theme, cached as the theme is): without a
// published version or without a logo, the bar stays as it was («S» and
// «Scalia HR»). With one logo only, the bar shows it in every mode (the editor
// warns about it). The values are checked before they reach a path; a read
// that fails or a row that is not as promised keeps Scalia's bar, reported
// with the request id (safeError), and the page always renders.

const Name = z.string().min(1).max(200);
const Size = z.number().int().min(1).max(2000);

function logoOf(stored: StoredLogo | null): BarLogo | null {
  if (stored === null) return null;
  const src = sessionBrandPath(stored.fileId, stored.sha256);
  if (src === null) throw new Error("bar brand: a logo's id or hash is not as stored_files keeps them");
  return { src, width: Size.parse(stored.width), height: Size.parse(stored.height) };
}

/** The bar's brand of the tenant, or null: Scalia's bar. */
export async function getBarBrand(tenantId: string): Promise<BarBrand | null> {
  try {
    const theme = await getTenantTheme(tenantId);
    if (theme === null || (theme.logoLight === null && theme.logoDark === null)) return null;
    return { name: Name.parse(theme.tenantName), light: logoOf(theme.logoLight), dark: logoOf(theme.logoDark) };
  } catch (error) {
    await safeError("theme.bar_brand", error);
    return null;
  }
}

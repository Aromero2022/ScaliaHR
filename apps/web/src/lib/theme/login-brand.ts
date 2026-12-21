import "server-only";
import { cache } from "react";
import { z } from "zod";
import { prisma } from "@/lib/db/tenant-client";
import { safeError } from "@/lib/errors/safe-error";
import { tenantSlugFromHost } from "@/lib/tenant/host";
import { BRAND_HEX } from "./brand";
import type { LoginBrandView } from "./login-brand-view";
import { PRESET_IDS } from "./tokens";

// D18 (Phase 11, PR 7c): the brand of a tenant's subdomain before a session
// (the user's answers 1, 3, 6 and 7; PR 7d adds its colors and font, answer 8). Only the host names the tenant, never
// the company code: on the app host there is no brand, before or after a code
// is typed. public.login_brand() answers only for an active tenant whose
// published version has the opt-in, so a tenant without it, a suspended one
// and a subdomain that does not exist all read as no brand, and the page keeps
// Scalia's. Its row is checked with zod before anything renders it; a value
// outside the lists or a read that fails also keeps Scalia's brand, reported
// with the request id (safeError). One read per request (cache), none cached
// across requests, so a change shows on the next load.

const FileId = z.guid().nullable();
const Sha256 = z.string().regex(/^[0-9a-f]{64}$/).nullable();
const Row = z
  .object({
    tenant_name: z.string().min(1).max(200),
    preset_id: z.enum(PRESET_IDS),
    logo_light_file_id: FileId,
    logo_light_sha256: Sha256,
    logo_dark_file_id: FileId,
    logo_dark_sha256: Sha256,
    login_background_file_id: FileId,
    login_background_sha256: Sha256,
    // PR 7d: the format here; brandProblems() in page-theme.ts checks the contrast before any CSS.
    primary_color: z.string().regex(BRAND_HEX).nullable(),
    secondary_color: z.string().regex(BRAND_HEX).nullable(),
    font_id: z.string().max(40).nullable(),
    // PR 7e-2a: the tab's icon.
    favicon_file_id: FileId,
    favicon_sha256: Sha256,
  })
  .strict();

/** The path that serves one of the published version's files, by id and hash (app/login/brand). */
export function loginBrandPath(fileId: string | null, sha256: string | null): string | null {
  return fileId && sha256 ? `/login/brand/${fileId.toLowerCase()}/${sha256}` : null;
}

/** The published brand of the host's tenant, or null: Scalia's brand (no opt-in, no such tenant, the app host). */
export const getLoginBrand = cache(async (host: string | null): Promise<LoginBrandView | null> => {
  const slug = tenantSlugFromHost(host);
  if (slug === null) return null;
  try {
    const rows = await prisma.$queryRaw<unknown[]>`
      SELECT tenant_name, preset_id, logo_light_file_id::text, logo_light_sha256, logo_dark_file_id::text,
             logo_dark_sha256, login_background_file_id::text, login_background_sha256, primary_color,
             secondary_color, font_id, favicon_file_id::text, favicon_sha256
      FROM public.login_brand(${slug})`;
    if (rows.length === 0) return null;
    const row = Row.parse(rows[0]);
    return {
      tenantName: row.tenant_name,
      presetId: row.preset_id,
      logoLight: loginBrandPath(row.logo_light_file_id, row.logo_light_sha256),
      logoDark: loginBrandPath(row.logo_dark_file_id, row.logo_dark_sha256),
      background: loginBrandPath(row.login_background_file_id, row.login_background_sha256),
      favicon: loginBrandPath(row.favicon_file_id, row.favicon_sha256),
      theme: { primary: row.primary_color, secondary: row.secondary_color, font: row.font_id },
    };
  } catch (error) {
    await safeError("theme.login_brand", error);
    return null;
  }
});

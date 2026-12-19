import "server-only";
import { cache } from "react";
import { z } from "zod";
import { safeError } from "@/lib/errors/safe-error";
import { headers } from "next/headers";
import { getClaims } from "@/lib/supabase/claims";
import { themeCss } from "./css";
import { getTenantTheme } from "./get-tenant-theme";
import { getLoginBrand } from "./login-brand";
import { DEFAULT_PRESET, DEFAULT_THEME_CSS } from "./index";
import { PRESETS } from "./presets";
import { FONT_STACKS, PRESET_IDS, type FontId, type PresetId } from "./tokens";

// D18 (PR 7c): the theme the root layout renders for this request. A tenant's
// preset is data from the database: its id and the preset's fonts are checked
// against the closed lists before themeCss() (7b's observation), and any value
// that fails, like any error reading it, leaves the page on Clean and reports
// the error with the request id (safeError, D27). The page always renders.

const PresetIdSchema = z.enum(PRESET_IDS);
const FontIdSchema = z.enum(Object.keys(FONT_STACKS) as [FontId, ...FontId[]]);
const PresetFontsSchema = z.object({ font: FontIdSchema, headingFont: FontIdSchema.optional() });

export interface PageTheme {
  presetId: PresetId;
  css: string;
}

export const CLEAN_PAGE_THEME: PageTheme = { presetId: DEFAULT_PRESET.id, css: DEFAULT_THEME_CSS };

/** themeCss of each preset, built once per process: the presets are code, only the choice is data. */
const cssByPreset = new Map<PresetId, string>();

/** The page theme of a stored preset id; throws (ZodError, ThemeValueError) on any value outside the lists. */
export function pageThemeOf(raw: unknown): PageTheme {
  const presetId = PresetIdSchema.parse(raw);
  let css = cssByPreset.get(presetId);
  if (css === undefined) {
    const preset = PRESETS[presetId];
    PresetFontsSchema.parse({ font: preset.font, headingFont: preset.headingFont });
    css = themeCss(preset);
    cssByPreset.set(presetId, css);
  }
  return { presetId, css };
}

/** The published preset of the tenant, or Clean (none published, or a value or a read that fails). */
export async function tenantPageTheme(tenantId: string): Promise<PageTheme> {
  let raw: string | null;
  try {
    raw = await getTenantTheme(tenantId);
  } catch (error) {
    await safeError("theme.read", error);
    return CLEAN_PAGE_THEME;
  }
  if (raw === null) return CLEAN_PAGE_THEME;
  try {
    return pageThemeOf(raw);
  } catch (error) {
    await safeError("theme.invalid", error);
    return CLEAN_PAGE_THEME;
  }
}

/** The preset of a subdomain's published brand (opt-in), or Clean. */
async function brandPageTheme(host: string | null): Promise<PageTheme> {
  const brand = await getLoginBrand(host);
  if (brand === null) return CLEAN_PAGE_THEME;
  try {
    return pageThemeOf(brand.presetId);
  } catch (error) {
    await safeError("theme.invalid", error);
    return CLEAN_PAGE_THEME;
  }
}

/**
 * One per request: the session tenant's theme. Without a tenant in the session
 * (no session, or a step token), the published brand of the subdomain when its
 * version has the opt-in (the user's answer 6: every page without a session on
 * that subdomain), else Clean. The app host never has a brand.
 */
export const getPageTheme = cache(async (): Promise<PageTheme> => {
  const tenantId = (await getClaims())?.tenantId;
  if (tenantId) return tenantPageTheme(tenantId);
  return brandPageTheme((await headers()).get("host"));
});

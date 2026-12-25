import "server-only";
import { cache } from "react";
import { z } from "zod";
import { safeError } from "@/lib/errors/safe-error";
import { headers } from "next/headers";
import { getClaims } from "@/lib/supabase/claims";
import { themeCss } from "./css";
import { getTenantTheme, type StoredTheme } from "./get-tenant-theme";
import { sessionBrandPath } from "./brand-path";
import { getLoginBrand } from "./login-brand";
import { brandedPreset, usableBrand } from "./brand";
import { DEFAULT_GLASS_VARIANT, GLASS_VARIANTS, type GlassVariant, withGlassVariant } from "./glass-variant";
import { DEFAULT_PRESET, DEFAULT_THEME_CSS } from "./index";
import { PRESETS } from "./presets";
import { FONT_STACKS, PRESET_IDS, type FontId, type PresetId } from "./tokens";

// D18 (PR 7c): the theme the root layout renders for this request. A tenant's
// preset is data from the database: its id and the preset's fonts are checked
// against the closed lists before themeCss() (7b's observation), and any value
// that fails, like any error reading it, leaves the page on Clean and reports
// the error with the request id (safeError, D27). The page always renders.
// PR 7d: the brand values too. A value that is not a color or a font of the
// list, or a primary that no longer reaches 3:1 on its preset (brandProblems),
// drops only that value: the page keeps the rest and the preset's own value,
// and the drop is reported the same way, once per process and stored value.
// PR 7e-2a: and the tab's icon, the published favicon. A session of the
// tenant reads it from /api/brand; a page without a session on a subdomain
// with the opt-in, from /login/brand; Clean and the app host have none, and
// the browser keeps its own.
// PR 7f-3: with Glass, a session of the tenant also gets the published variant
// (<html data-glass-variant>, globals.css) and «Intenso»'s corrected colors. The
// login has no layer, so its brand is Glass with its own colors.

const PresetIdSchema = z.enum(PRESET_IDS);
const GlassVariantSchema = z.enum(GLASS_VARIANTS).nullable();
const FontIdSchema = z.enum(Object.keys(FONT_STACKS) as [FontId, ...FontId[]]);
const PresetFontsSchema = z.object({ font: FontIdSchema, headingFont: FontIdSchema.optional() });

export interface PageTheme {
  presetId: PresetId;
  css: string;
  /** PR 7e-2a: the path of the published favicon (a PNG), or null for none. */
  favicon: string | null;
  /** PR 7f-3: the published variant of Glass, or null: another preset, or a page without a session. */
  glassVariant: GlassVariant | null;
}

export const CLEAN_PAGE_THEME: PageTheme = { presetId: DEFAULT_PRESET.id, css: DEFAULT_THEME_CSS, favicon: null, glassVariant: null };

/** What a theme version stores, as read: the preset id, the brand values and Glass's variant, each checked here. */
export interface StoredThemeValues {
  presetId: unknown;
  primary?: unknown;
  secondary?: unknown;
  font?: unknown;
  glassVariant?: unknown;
}

/** Text or null, as the columns are; only the type: usableBrand() checks each value and drops what it cannot use. */
const StoredBrandSchema = z.object({
  primary: z.string().nullable(),
  secondary: z.string().nullable(),
  font: z.string().nullable(),
});

/**
 * themeCss of each stored preset and brand, built once per process; bounded, since the brands are data. Keyed
 * by the values as stored: a hit checks nothing again, and a value left out is reported once per process and
 * value, not on every page.
 */
const cssByTheme = new Map<string, string>();
export const PAGE_THEME_CSS_ENTRIES = 256;

/**
 * The page theme of a stored version; throws (ZodError, ThemeValueError) on a
 * preset or a Glass variant outside its list. A brand value that cannot be used is left out and
 * reported (safeError), never thrown.
 */
export async function pageThemeOf(stored: StoredThemeValues): Promise<Omit<PageTheme, "favicon">> {
  const presetId = PresetIdSchema.parse(stored.presetId);
  const raw = StoredBrandSchema.parse({ primary: stored.primary ?? null, secondary: stored.secondary ?? null, font: stored.font ?? null });
  const glassVariant = GlassVariantSchema.parse(stored.glassVariant ?? null);
  const key = JSON.stringify([presetId, raw.primary, raw.secondary, raw.font, glassVariant]);
  let css = cssByTheme.get(key);
  if (css === undefined) {
    const preset = withGlassVariant(PRESETS[presetId], glassVariant ?? DEFAULT_GLASS_VARIANT);
    const { brand, dropped } = usableBrand(preset, raw);
    if (dropped.length > 0) await safeError("theme.brand_dropped", new Error(`theme brand values left out: ${dropped.join(", ")}`));
    const themed = brandedPreset(preset, brand);
    PresetFontsSchema.parse({ font: themed.font, headingFont: themed.headingFont });
    css = themeCss(themed);
    // Oldest first out: a Map keeps insertion order.
    const oldest = cssByTheme.keys().next().value;
    if (cssByTheme.size >= PAGE_THEME_CSS_ENTRIES && oldest !== undefined) cssByTheme.delete(oldest);
    cssByTheme.set(key, css);
  }
  return { presetId, css, glassVariant };
}

/** The published theme of the tenant, or Clean (none published, or a preset or a read that fails). */
export async function tenantPageTheme(tenantId: string): Promise<PageTheme> {
  let raw: StoredTheme | null;
  try {
    raw = await getTenantTheme(tenantId);
  } catch (error) {
    await safeError("theme.read", error);
    return CLEAN_PAGE_THEME;
  }
  if (raw === null) return CLEAN_PAGE_THEME;
  try {
    const favicon = raw.favicon ? sessionBrandPath(raw.favicon.fileId, raw.favicon.sha256) : null;
    // PR 7e-2a: a published favicon whose path cannot be built is left out, and said, like the bar's logo.
    if (raw.favicon && favicon === null) await safeError("theme.favicon", new Error("the published favicon's id or hash is out of shape"));
    return { ...(await pageThemeOf(raw)), favicon };
  } catch (error) {
    await safeError("theme.invalid", error);
    return CLEAN_PAGE_THEME;
  }
}

/** The theme of a subdomain's published brand (opt-in): its preset, colors and font (answer 8 of PR 7d), or Clean. */
async function brandPageTheme(host: string | null): Promise<PageTheme> {
  const brand = await getLoginBrand(host);
  if (brand === null) return CLEAN_PAGE_THEME;
  try {
    return { ...(await pageThemeOf({ presetId: brand.presetId, ...brand.theme })), favicon: brand.favicon };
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

// D18 (Phase 11, PR 7d): a company's brand on top of its preset. The primary
// color is the accent, the secondary the header bar, and one font sets the
// body and the headings (the user's answers 2 to 6 of 2026-12-19, ROADMAP).
// Only the primary can fail: in light mode it is the accent as chosen, so it
// needs 3:1 on the four surfaces a control rests on, the same rule as
// public.theme_primary_ok() in the database. Every other value is derived to
// pass by construction: the dark and high-contrast variants, the text on each
// fill, and the header's text, which is also the focus ring inside the header.
// PR 7f-3: with Glass and «Intenso» (preset.intense) the primary also needs
// 3:1 on both ends of a light pane, the same verdict as theme_primary_ok()
// with the variant; in dark mode paintedColors() derives its fill and text.
// No zod and no preset palette here: the editor's preview runs this in the
// browser with the palettes its page passes as props.
import { contrastFailures, contrastRatio, ensureContrast, mix } from "./contrast";
import { paintedColors, paneEnds } from "./glass-variant";
import { deriveHighContrast } from "./high-contrast";
import type { ColorSet, ColorToken, FontId, ThemePreset } from "./tokens";

/** Fonts a company may choose: one for body and headings. Source Serif 4 stays Editorial's headings only. */
export const BRAND_FONTS = ["inter", "source-sans-3", "atkinson-hyperlegible"] as const satisfies readonly FontId[];
export type BrandFontId = (typeof BRAND_FONTS)[number];

export type BrandRole = "primary" | "secondary" | "font";

/** What a theme version stores; null keeps the preset's own value. Colors are lowercase #rrggbb. */
export interface Brand {
  primary: string | null;
  secondary: string | null;
  font: BrandFontId | null;
}

/** Shared by every caller: frozen, so none can change it for the rest of the process. */
export const NO_BRAND: Readonly<Brand> = Object.freeze({ primary: null, secondary: null, font: null });

/** A brand as it arrives (a stored row, a form): any text, checked by brandProblems(). */
export interface BrandInput {
  primary: string | null;
  secondary: string | null;
  font: string | null;
}

/**
 * The same format as the database's CHECK on primary_color and secondary_color, and the one the zod schemas
 * use (theme-input, theme-read, login-brand): one regex, so the form, the action and the reads never drift.
 */
export const BRAND_HEX = /^#[0-9a-f]{6}$/;
export const isBrandHex = (value: string): boolean => BRAND_HEX.test(value);
export const isBrandFont = (value: string): value is BrandFontId => (BRAND_FONTS as readonly string[]).includes(value);

/** The minimum of a control's color against the surface it rests on (WCAG 1.4.11). */
export const PRIMARY_MIN = 3;
const TEXT_MIN = 4.5;

const RESTING = ["canvas", "surface", "surface-muted", "surface-raised"] as const;
const SURFACES = [...RESTING, "surface-hover"] as const;
const ACCENT_TOKENS: readonly ColorToken[] = ["accent", "accent-hover", "accent-fg", "accent-subtle", "accent-line", "on-accent"];
const HEADER_TOKENS: readonly ColorToken[] = ["header", "on-header", "header-control", "header-hover"];

/**
 * The light surfaces the primary color rests on, in the order public.theme_preset_light() returns them; with
 * «Intenso», the two ends of its panes after them (PR 7f-3).
 */
export function restingLight(preset: ThemePreset): string[] {
  const { colors } = preset.light;
  return [...RESTING.map((token) => colors[token]), ...(preset.intense ? paneEnds(colors, "intense") : [])];
}

/** Whether `color` may be the primary color of `preset`: 3:1 on each surface of restingLight(), unrounded. */
export function primaryPasses(preset: ThemePreset, color: string): boolean {
  return isBrandHex(color) && restingLight(preset).every((bg) => contrastRatio(color, bg) >= PRIMARY_MIN);
}

/** White text when it reaches 4.5:1 on the fill, else black (which then always does). */
const textOn = (fill: string) => (contrastRatio("#ffffff", fill) >= TEXT_MIN ? "#ffffff" : "#000000");
const away = (text: string) => (text === "#ffffff" ? "#000000" : "#ffffff");

/** The accent family on `fill`, with its text and tint taken from `base` (the color the company chose). */
function accentFamily(fill: string, base: string, colors: ColorSet, subtleMix: number): Partial<ColorSet> {
  const on = textOn(fill);
  const fg = ensureContrast(base, SURFACES.map((t) => colors[t]), TEXT_MIN);
  const subtle = ensureContrast(mix(base, colors.surface, subtleMix), [fg, colors.fg, colors["fg-muted"]], TEXT_MIN);
  return {
    accent: fill,
    "on-accent": on,
    "accent-hover": ensureContrast(mix(fill, away(on), 0.12), [on], TEXT_MIN),
    "accent-fg": fg,
    "accent-subtle": subtle,
    "accent-line": mix(fg, colors.surface, 0.6),
  };
}

/** The header bar on `bar`: its text (also the focus ring inside it), its controls' boundary and their hover. */
function headerFamily(bar: string): Partial<ColorSet> {
  const on = textOn(bar);
  return {
    header: bar,
    "on-header": on,
    "header-control": ensureContrast(mix(bar, on, 0.5), [bar], PRIMARY_MIN),
    "header-hover": ensureContrast(mix(bar, on, 0.12), [on], TEXT_MIN),
  };
}

/**
 * `preset` with `brand` applied. Expects a brand that brandProblems() accepts;
 * an empty brand returns the preset itself.
 */
export function brandedPreset(preset: ThemePreset, brand: Brand): ThemePreset {
  if (brand.primary === null && brand.secondary === null && brand.font === null) return preset;
  const light: ColorSet = { ...preset.light.colors };
  const dark: ColorSet = { ...preset.dark.colors };
  if (brand.primary !== null) {
    // Light: the color as chosen. Dark: the nearest one that reaches 3:1 on the dark surfaces.
    Object.assign(light, accentFamily(brand.primary, brand.primary, preset.light.colors, 0.92));
    const darkFill = ensureContrast(brand.primary, RESTING.map((t) => dark[t]), PRIMARY_MIN);
    Object.assign(dark, accentFamily(darkFill, brand.primary, preset.dark.colors, 0.8));
  }
  if (brand.secondary !== null) {
    Object.assign(light, headerFamily(brand.secondary));
    // Dark: the color deepened toward the canvas, so the bar does not glare.
    Object.assign(dark, headerFamily(mix(brand.secondary, dark.canvas, 0.6)));
  }
  const { headingFont, ...rest } = preset;
  return {
    ...rest,
    // One font for body and headings; with none chosen, the preset's (and Editorial's serif headings).
    ...(brand.font === null ? { font: preset.font, ...(headingFont === undefined ? {} : { headingFont }) } : { font: brand.font }),
    light: { ...preset.light, colors: light },
    dark: { ...preset.dark, colors: dark },
  };
}

/**
 * The roles of `brand` that `preset` cannot take: a malformed value, a
 * primary under 3:1, or (defensively, since the rest is derived to pass) any
 * failing pair of the four color sets (with «Intenso», also with either end
 * of a pane as the surface). Empty means the brand may be saved.
 */
export function brandProblems(preset: ThemePreset, input: BrandInput): BrandRole[] {
  const problems = new Set<BrandRole>();
  if (input.primary !== null && !primaryPasses(preset, input.primary)) problems.add("primary");
  if (input.secondary !== null && !isBrandHex(input.secondary)) problems.add("secondary");
  if (input.font !== null && !isBrandFont(input.font)) problems.add("font");
  if (problems.size > 0) return [...problems];
  const brand: Brand = { primary: input.primary, secondary: input.secondary, font: input.font as BrandFontId | null };
  let sets: [ColorSet, boolean][];
  try {
    const themed = brandedPreset(preset, brand);
    const painted = (mode: "light" | "dark"): [ColorSet, boolean][] => {
      const colors = paintedColors(themed, mode);
      const panes = themed.intense ? paneEnds(themed[mode].colors, "intense").map((surface) => ({ ...colors, surface })) : [];
      return [colors, ...panes].map((set) => [set, false]);
    };
    sets = [
      ...painted("light"),
      ...painted("dark"),
      [deriveHighContrast(themed.light.colors, themed.contrastOverrides?.light), true],
      [deriveHighContrast(themed.dark.colors, themed.contrastOverrides?.dark), true],
    ];
  } catch {
    // ensureContrast found no color: blame the colors the brand sets.
    if (brand.primary !== null) problems.add("primary");
    if (brand.secondary !== null) problems.add("secondary");
    return [...problems];
  }
  for (const [colors, highContrast] of sets) {
    for (const failure of contrastFailures(colors, highContrast)) {
      if (ACCENT_TOKENS.includes(failure.fg) || ACCENT_TOKENS.includes(failure.bg)) problems.add("primary");
      else if (HEADER_TOKENS.includes(failure.fg) || HEADER_TOKENS.includes(failure.bg)) problems.add("secondary");
    }
  }
  return [...problems];
}

/** `brand` without the roles brandProblems() names: what a page renders when a stored brand no longer passes. */
export function usableBrand(preset: ThemePreset, input: BrandInput): { brand: Brand; dropped: BrandRole[] } {
  const dropped = brandProblems(preset, input);
  const font = input.font !== null && isBrandFont(input.font) && !dropped.includes("font") ? input.font : null;
  return {
    brand: {
      primary: dropped.includes("primary") ? null : input.primary,
      secondary: dropped.includes("secondary") ? null : input.secondary,
      font,
    },
    dropped,
  };
}

/** Starting hues of the primary suggestions, each moved just enough to reach 3:1 on the preset. */
export const PRIMARY_HUES = [
  { id: "blue", hex: "#1d4ed8" },
  { id: "teal", hex: "#0f766e" },
  { id: "green", hex: "#15803d" },
  { id: "orange", hex: "#c2410c" },
  { id: "red", hex: "#b91c1c" },
  { id: "pink", hex: "#be185d" },
  { id: "purple", hex: "#7e22ce" },
  { id: "indigo", hex: "#4338ca" },
  { id: "brown", hex: "#92400e" },
] as const;

/** Header suggestions: deep tones, so the bar reads as the brand (any color passes: its text is derived). */
export const SECONDARY_HUES = [
  { id: "navy", hex: "#1f2a44" },
  { id: "teal", hex: "#0f3d3e" },
  { id: "forest", hex: "#1b4332" },
  { id: "burgundy", hex: "#5b1a2b" },
  { id: "plum", hex: "#3b0764" },
  { id: "charcoal", hex: "#1f2937" },
  { id: "brown", hex: "#4a2c17" },
  { id: "slate", hex: "#334155" },
] as const;

export type PrimaryHueId = (typeof PRIMARY_HUES)[number]["id"];
export type SecondaryHueId = (typeof SECONDARY_HUES)[number]["id"];
export type SuggestionId = PrimaryHueId | SecondaryHueId;

/** A suggested color of one role: its id names it in that role's list of labels (es-MX primaryHues, secondaryHues). */
export interface Suggestion<Id extends SuggestionId = SuggestionId> {
  id: Id;
  hex: string;
}

/**
 * Up to eight distinct primary colors that already pass on `preset`, none of them the preset's own accent
 * (brand.test.ts checks that every preset gets eight).
 */
export function primarySuggestions(preset: ThemePreset): Suggestion<PrimaryHueId>[] {
  const own = preset.light.colors.accent.toLowerCase();
  const seen = new Set<string>([own]);
  const out: Suggestion<PrimaryHueId>[] = [];
  for (const hue of PRIMARY_HUES) {
    const hex = ensureContrast(hue.hex, restingLight(preset), PRIMARY_MIN);
    if (seen.has(hex)) continue;
    seen.add(hex);
    out.push({ id: hue.id, hex });
    if (out.length === 8) break;
  }
  return out;
}

/** Eight header colors; the preset's own (its surface) is «Usar el del preset». */
export function secondarySuggestions(): Suggestion<SecondaryHueId>[] {
  return SECONDARY_HUES.map((hue) => ({ id: hue.id, hex: hue.hex }));
}

/**
 * A primary color near `color` that passes on `preset`: what «Aplicar
 * sugerencia» puts in the field. Null for a value that is not a color.
 */
export function suggestPrimary(preset: ThemePreset, color: string): string | null {
  if (!isBrandHex(color)) return null;
  return ensureContrast(color, restingLight(preset), PRIMARY_MIN);
}

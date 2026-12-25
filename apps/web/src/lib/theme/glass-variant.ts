// D18, D40 (Phase 11, PR 7f-3): the three variants of Glass's layer and the
// colors «Intenso» corrects (the user's answers of 2026-12-25, ROADMAP). A
// variant only picks how much of the background the veil and the panes let
// through and which boxes are panes: a closed list, with no value a company
// can change. globals.css paints it, on <html data-glass-variant>;
// glass-layer.test.ts keeps GLASS_LAYER equal to its values.
//
// «Panel» and «Tarjetas» show so little of the background that a pane stays
// among the preset's resting surfaces, and every token holds on it. «Intenso»
// does not: over a black image a light pane is #c3c4c5, and over a white one a
// dark pane is #424954. So in that variant alone each text, boundary and
// indicator that falls short moves until it holds on both ends of a pane, and
// each solid fill takes the text that reads better on it, white or near black.
// It is derived, as high contrast is, so a company's primary color goes
// through it too. High contrast itself does not change with the variant: it
// is derived from the preset's own colors, on solid surfaces.
// No zod and no preset palette here (D40): the editor runs this in the browser.
import { contrastRatio, ensureContrast, mix } from "./contrast";
import { type ColorSet, type ColorToken, onToken, SOLID_TOKENS, SURFACE_TOKENS, type ThemePreset, TINTED_FAMILIES } from "./tokens";

/** The database's CHECK holds the same list (theme_versions_glass_variant_check). */
export const GLASS_VARIANTS = ["panel", "cards", "intense"] as const;
export type GlassVariant = (typeof GLASS_VARIANTS)[number];
export const DEFAULT_GLASS_VARIANT: GlassVariant = "panel";

/** How opaque the veil (the canvas color) and the panes (the surface color) are, from 0 to 1. */
export const GLASS_LAYER: Readonly<Record<GlassVariant, { veil: number; pane: number }>> = {
  panel: { veil: 0.72, pane: 0.8 },
  cards: { veil: 0.72, pane: 0.8 },
  intense: { veil: 0.45, pane: 0.6 },
};

/** Near black: the dark canvas of Glass. With white, the two texts a solid fill of «Intenso» may carry. */
export const NEAR_BLACK = "#070d18";

const TEXT_MIN = 4.5;
const COMPONENT_MIN = 3;
/** The boundary of a control keeps more than the 3:1 it needs (the user's answer 13). */
const CONTROL_MIN = 3.2;

const channels = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));

/** `top` at `alpha` over `under`, each channel rounded toward the background's extreme (the worse way). */
function over(top: string, alpha: number, under: string, round: (n: number) => number): string {
  const below = channels(under);
  // Nine decimals first: 0.6 * 255 is not whole in floating point, and floor or ceil would then move a channel by one.
  return `#${channels(top)
    .map((c, i) => round(Number((c * alpha + below[i]! * (1 - alpha)).toFixed(9))).toString(16).padStart(2, "0"))
    .join("")}`;
}

/** What a pane can show at most: over a black background, and over a white one. Any image lies between the two. */
export function paneEnds(colors: ColorSet, variant: GlassVariant): [dark: string, light: string] {
  const { veil, pane } = GLASS_LAYER[variant];
  const end = (image: string, round: (n: number) => number) => over(colors.surface, pane, over(colors.canvas, veil, image, round), round);
  return [end("#000000", Math.floor), end("#ffffff", Math.ceil)];
}

/** `preset` as its variant paints it. Only Glass has variants, and only «Intenso» changes a color or a rule. */
export function withGlassVariant(preset: ThemePreset, variant: GlassVariant): ThemePreset {
  return preset.id === "glass" && variant === "intense" ? { ...preset, intense: true } : preset;
}

/** White or near black, whichever reads better on `fill`. */
const textOn = (fill: string) => (contrastRatio("#ffffff", fill) >= contrastRatio(NEAR_BLACK, fill) ? "#ffffff" : NEAR_BLACK);

/** `base` with every token that falls short on a pane of «Intenso» moved until it holds there and on the solid surfaces. */
function intenseColors(base: ColorSet): ColorSet {
  const ends = paneEnds(base, "intense");
  const surfaces = [...SURFACE_TOKENS.map((t) => base[t]), ...ends];
  const resting = [...SURFACE_TOKENS.filter((t) => t !== "surface-hover").map((t) => base[t]), ...ends];
  const c: ColorSet = { ...base };
  for (const token of ["fg", "fg-muted", "fg-subtle"] as const) c[token] = ensureContrast(c[token], surfaces, TEXT_MIN);
  for (const family of TINTED_FAMILIES) {
    const fg = `${family}-fg` as ColorToken;
    c[fg] = ensureContrast(c[fg], [...surfaces, base[`${family}-subtle` as ColorToken]], TEXT_MIN);
  }
  c.control = ensureContrast(c.control, resting, CONTROL_MIN);
  c.focus = ensureContrast(c.focus, resting, COMPONENT_MIN);
  c["surface-strong"] = ensureContrast(c["surface-strong"], resting, COMPONENT_MIN);
  for (const solid of SOLID_TOKENS) {
    const on = onToken(solid);
    const fill = ensureContrast(c[solid], resting, COMPONENT_MIN);
    const text = textOn(fill);
    if (fill === c[solid] && text === c[on]) continue;
    c[solid] = fill;
    c[on] = text;
    c[`${solid}-hover` as ColorToken] = ensureContrast(mix(fill, text === "#ffffff" ? "#000000" : "#ffffff", 0.12), [text], TEXT_MIN);
  }
  return c;
}

/** The colors `preset` paints in a mode without high contrast: its own, or «Intenso»'s. */
export function paintedColors(preset: ThemePreset, mode: "light" | "dark"): ColorSet {
  return preset.intense ? intenseColors(preset[mode].colors) : preset[mode].colors;
}

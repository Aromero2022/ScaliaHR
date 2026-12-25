import { describe, expect, it } from "vitest";
import { type Brand, NO_BRAND, brandedPreset, brandProblems, primaryPasses, primarySuggestions, restingLight, suggestPrimary, usableBrand } from "@/lib/theme/brand";
import { contrastFailures, contrastPairs, contrastRatio, luminance } from "@/lib/theme/contrast";
import { themeCss } from "@/lib/theme/css";
import { GLASS_VARIANTS, NEAR_BLACK, paintedColors, paneEnds, withGlassVariant } from "@/lib/theme/glass-variant";
import { deriveHighContrast } from "@/lib/theme/high-contrast";
import { logoSuggestions } from "@/lib/theme/logo-colors";
import { PRESETS } from "@/lib/theme/presets";
import { type ColorSet, onToken, PRESET_IDS, SOLID_TOKENS } from "@/lib/theme/tokens";

/**
 * D18, D40 (PR 7f-3): the colors «Intenso» corrects, and its rule for the primary color (the user's answers 4, 5, 6
 * and 10 of 2026-12-25). Its panes let 60 % of the surface color and 45 % of the canvas show over the background,
 * so a pane is any color between its two ends (over black and over white), and every pair has to hold on both. The
 * values are derived, never written by hand: the test holds what they must reach, for the preset and for a
 * company's primary color, and the final values of the preset, so none changes unseen.
 */
const INTENSE = withGlassVariant(PRESETS.glass, "intense");
const MODES = ["light", "dark"] as const;
const grid = (levels: string[]) => levels.flatMap((r) => levels.flatMap((g) => levels.map((b) => `#${r}${g}${b}`)));
const FINE = grid([..."0123456789abcdef"].map((d) => d + d));
const GRID = grid(["00", "33", "66", "99", "cc", "ff"]);
const brand = (patch: Partial<Brand>): Brand => ({ ...NO_BRAND, ...patch });

/** What fails with `colors` on the solid surfaces and on both ends of a pane of `base`. */
function failures(colors: ColorSet, base: ColorSet): string[] {
  const ends = paneEnds(base, "intense");
  const out = contrastFailures(colors, false).map((f) => `${f.fg} on ${f.bg}: ${f.ratio.toFixed(2)}`);
  for (const pair of contrastPairs().filter((p) => p.bg === "surface")) {
    for (const end of ends) {
      const ratio = contrastRatio(colors[pair.fg], end);
      if (ratio < pair.min) out.push(`${pair.fg} on ${end}: ${ratio.toFixed(2)}`);
    }
    // Between the two ends a color could meet its own luminance and pass against both.
    const l = luminance(colors[pair.fg]);
    if ((l - luminance(ends[0])) * (l - luminance(ends[1])) <= 0) out.push(`${pair.fg} lies between the pane's two ends`);
  }
  return out;
}

/** Each solid fill: 3:1 on both ends of a pane, and the better of white and near black on it, at 4.5:1. */
function solidFailures(colors: ColorSet, base: ColorSet): string[] {
  const out: string[] = [];
  for (const solid of SOLID_TOKENS) {
    const fill = colors[solid];
    const text = colors[onToken(solid)];
    for (const end of paneEnds(base, "intense")) if (contrastRatio(fill, end) < 3) out.push(`${solid} ${fill} on ${end}: ${contrastRatio(fill, end).toFixed(2)}`);
    if (contrastRatio(text, fill) < 4.5) out.push(`text ${text} on ${solid} ${fill}: ${contrastRatio(text, fill).toFixed(2)}`);
    const best = Math.max(contrastRatio("#ffffff", fill), contrastRatio(NEAR_BLACK, fill));
    if (contrastRatio(text, fill) < best) out.push(`text ${text} on ${solid} ${fill} is not the better of white and near black`);
  }
  return out;
}

describe("the variants of Glass", () => {
  it("change nothing of another preset, nor of Glass with «Panel» or «Tarjetas»", () => {
    for (const id of PRESET_IDS) {
      for (const variant of GLASS_VARIANTS) {
        const intense = id === "glass" && variant === "intense";
        const preset = withGlassVariant(PRESETS[id], variant);
        expect(preset === PRESETS[id], `${id} ${variant}`).toBe(!intense);
        expect(themeCss(preset) === themeCss(PRESETS[id]), `${id} ${variant}`).toBe(!intense);
      }
    }
    // The registry's preset is not touched.
    expect(PRESETS.glass).not.toHaveProperty("intense");
  });

  it("have the pane's ends the plan was approved with", () => {
    expect(paneEnds(PRESETS.glass.light.colors, "intense")).toEqual(["#c3c4c5", "#fcfdfe"]);
    expect(paneEnds(PRESETS.glass.dark.colors, "intense")).toEqual(["#090f1a", "#424954"]);
    for (const variant of ["panel", "cards"] as const) {
      expect(paneEnds(PRESETS.glass.light.colors, variant)).toEqual(["#edeeef", "#fcfdfe"]);
      expect(paneEnds(PRESETS.glass.dark.colors, variant)).toEqual(["#0c1421", "#1b2331"]);
    }
  });
});

describe("«Intenso»'s colors", () => {
  for (const mode of MODES) {
    const base = PRESETS.glass[mode].colors;

    it(`${mode}: every pair holds on both ends of a pane and on the solid surfaces; the preset's own colors do not`, () => {
      expect(failures(paintedColors(INTENSE, mode), base)).toEqual([]);
      expect(solidFailures(paintedColors(INTENSE, mode), base)).toEqual([]);
      expect(failures(base, base).length).toBeGreaterThan(5);
    });

    it(`${mode}: the surfaces, the header, the focus ring and the tints stay the preset's`, () => {
      const painted = paintedColors(INTENSE, mode);
      for (const token of ["canvas", "surface", "surface-raised", "surface-muted", "surface-hover", "header", "on-header", "header-control", "focus", "line", "fg", "accent-subtle", "danger-subtle"] as const) {
        expect(painted[token], token).toBe(base[token]);
      }
    });
  }

  it("are these, and every other token is the preset's", () => {
    const corrected = (mode: (typeof MODES)[number]) =>
      Object.fromEntries(Object.entries(paintedColors(INTENSE, mode)).filter(([token, value]) => value !== PRESETS.glass[mode].colors[token as keyof ColorSet]));
    expect(corrected("light")).toEqual({
      "surface-strong": "#5e6d7f",
      "fg-muted": "#3e526f",
      "fg-subtle": "#425267",
      control: "#5a697a",
      "accent-fg": "#095199",
      success: "#147c3b",
      "success-hover": "#126d34",
      "success-fg": "#0f5e2d",
      warning: "#af5109",
      "warning-hover": "#9a4708",
      "warning-fg": "#833d06",
      danger: "#d12424",
      "danger-hover": "#b82020",
      "danger-fg": "#a11818",
      "info-fg": "#025684",
      "category-1-fg": "#1a45c0",
      "category-2-fg": "#6525ca",
      "category-3-fg": "#0b596e",
    });
    expect(corrected("dark")).toEqual({
      "surface-strong": "#8497b0",
      "fg-subtle": "#a9b8cc",
      control: "#899bb3",
      accent: "#5e99d9",
      "accent-hover": "#71a5de",
      "on-accent": NEAR_BLACK,
      success: "#50a66f",
      "success-hover": "#65b180",
      "on-success": NEAR_BLACK,
      warning: "#c48841",
      "warning-hover": "#cb9658",
      "on-warning": NEAR_BLACK,
      danger: "#e87171",
      "danger-hover": "#eb8282",
      "danger-fg": "#fa9e9e",
      "on-danger": NEAR_BLACK,
      info: "#449ecd",
      "info-hover": "#5aaad3",
      "info-fg": "#4ac3f9",
      "on-info": NEAR_BLACK,
      "category-1-fg": "#85bafc",
      "category-2-fg": "#bfabfc",
    });
  });

  it("light keeps white text on its solids; dark takes near black on the five", () => {
    for (const solid of SOLID_TOKENS) {
      expect(paintedColors(INTENSE, "light")[onToken(solid)], solid).toBe("#ffffff");
      expect(paintedColors(INTENSE, "dark")[onToken(solid)], solid).toBe(NEAR_BLACK);
    }
    expect(SOLID_TOKENS).toHaveLength(5);
  });

  it("high contrast is the same in the three variants, derived from the preset's own colors", () => {
    const more = (css: string) => [...css.matchAll(/data-contrast="more"[^{]*\{([^}]*)\}/g)].map((m) => m[1]);
    const intense = more(themeCss(INTENSE));
    expect(intense.length).toBeGreaterThan(0);
    expect(intense).toEqual(more(themeCss(PRESETS.glass)));
    expect(themeCss(INTENSE)).toContain(`--theme-fg-subtle:${deriveHighContrast(PRESETS.glass.light.colors, PRESETS.glass.contrastOverrides?.light)["fg-subtle"]};`);
  });
});

describe("«Intenso»'s primary color (the user's answer 10)", () => {
  it("needs 3:1 on both ends of a light pane too: #dc2626 passes with «Panel» and «Tarjetas» and not with «Intenso»", () => {
    expect(restingLight(INTENSE)).toEqual([...restingLight(PRESETS.glass), "#c3c4c5", "#fcfdfe"]);
    for (const variant of ["panel", "cards"] as const) expect(brandProblems(withGlassVariant(PRESETS.glass, variant), brand({ primary: "#dc2626" })), variant).toEqual([]);
    expect(brandProblems(INTENSE, brand({ primary: "#dc2626" }))).toEqual(["primary"]);
    expect(contrastRatio("#dc2626", "#c3c4c5")).toBeCloseTo(2.76, 2);
    // A page never paints one that was stored all the same.
    expect(usableBrand(INTENSE, brand({ primary: "#dc2626" }))).toEqual({ brand: NO_BRAND, dropped: ["primary"] });
  });

  it("accepts exactly what reaches 3:1 on those surfaces, never more than «Panel» does", () => {
    let stricter = 0;
    for (const color of FINE) {
      const passes = primaryPasses(INTENSE, color);
      expect(passes, color).toBe(restingLight(INTENSE).every((bg) => contrastRatio(color, bg) >= 3));
      if (passes) expect(primaryPasses(PRESETS.glass, color), color).toBe(true);
      else if (primaryPasses(PRESETS.glass, color)) stricter++;
    }
    expect(stricter).toBeGreaterThan(50);
  });

  it("offers a suggestion that passes for one that does not, and eight suggestions and the logo's colors that do", () => {
    const fixed = suggestPrimary(INTENSE, "#dc2626")!;
    expect(primaryPasses(INTENSE, fixed)).toBe(true);
    expect(brandProblems(INTENSE, brand({ primary: fixed }))).toEqual([]);
    const suggestions = primarySuggestions(INTENSE);
    expect(suggestions).toHaveLength(8);
    expect(new Set(suggestions.map((s) => s.hex)).size).toBe(8);
    for (const { hex } of [...suggestions, ...logoSuggestions(INTENSE, ["#dc2626", "#93c5fd", "#0f766e"]).primary.map((hex) => ({ hex }))]) {
      expect(primaryPasses(INTENSE, hex), hex).toBe(true);
    }
  });

  // The user's list for the text on a solid: the example's color, both ends of the suggestions, and a light and a dark
  // color of the administrator's. The light one is the lightest of 4 096 that the rule takes.
  const suggestions = primarySuggestions(INTENSE);
  const accepted = FINE.filter((color) => primaryPasses(INTENSE, color)).sort((a, b) => luminance(a) - luminance(b));
  it.each([
    ["the preset's own color", null],
    ["the first suggestion", suggestions[0]!.hex],
    ["the last suggestion", suggestions.at(-1)!.hex],
    ["the lightest color it takes", accepted.at(-1)!],
    ["a dark color", "#1a0033"],
    ["black", "#000000"],
  ])("with %s, each solid stands 3:1 on the pane and its text is the better of white and near black, at 4.5:1", (_name, primary) => {
    expect(brandProblems(INTENSE, brand({ primary }))).toEqual([]);
    const branded = brandedPreset(INTENSE, brand({ primary }));
    for (const mode of MODES) {
      const painted = paintedColors(branded, mode);
      expect(solidFailures(painted, PRESETS.glass[mode].colors), mode).toEqual([]);
      expect(failures(painted, PRESETS.glass[mode].colors), mode).toEqual([]);
    }
    // In light mode the color stays the administrator's.
    if (primary !== null) expect(paintedColors(branded, "light").accent).toBe(primary);
  });

  it("holds for every color it takes, of 216", { timeout: 30_000 }, () => {
    let taken = 0;
    for (const color of GRID) {
      const passes = primaryPasses(INTENSE, color);
      expect(brandProblems(INTENSE, brand({ primary: color })), color).toEqual(passes ? [] : ["primary"]);
      if (!passes) continue;
      taken++;
      const branded = brandedPreset(INTENSE, brand({ primary: color }));
      for (const mode of MODES) {
        expect(solidFailures(paintedColors(branded, mode), PRESETS.glass[mode].colors), `${color} ${mode}`).toEqual([]);
        expect(failures(paintedColors(branded, mode), PRESETS.glass[mode].colors), `${color} ${mode}`).toEqual([]);
      }
    }
    expect(taken).toBeGreaterThan(40);
  });
});

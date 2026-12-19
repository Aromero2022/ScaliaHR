import { describe, expect, it } from "vitest";
import {
  BRAND_FONTS,
  type Brand,
  NO_BRAND,
  brandProblems,
  brandedPreset,
  primaryPasses,
  primarySuggestions,
  restingLight,
  secondarySuggestions,
  suggestPrimary,
  usableBrand,
} from "@/lib/theme/brand";
import { contrastFailures, contrastRatio } from "@/lib/theme/contrast";
import { themeCss } from "@/lib/theme/css";
import { deriveHighContrast } from "@/lib/theme/high-contrast";
import { PRESETS } from "@/lib/theme/presets";
import { PRESET_IDS } from "@/lib/theme/tokens";

/**
 * D18 (PR 7d): a company's primary color, secondary color and font on each
 * of the six presets. The user's answers of 2026-12-19: a primary that does
 * not reach 3:1 is refused (2), the dark and high-contrast variants derive by
 * themselves (3), one font for body and headings (5 and its precision), the
 * suggestions already pass (6), the focus ring stays the preset's (10) and,
 * inside the header, is the header's text at 4.5:1 (precision to 10).
 */

const grid = (levels: string[]) => levels.flatMap((r) => levels.flatMap((g) => levels.map((b) => `#${r}${g}${b}`)));
/** 4 096 colors for the cheap 3:1 rule; 216 for the checks that derive and test every pair of four sets. */
const FINE = grid([..."0123456789abcdef"].map((d) => d + d));
const GRID = grid(["00", "33", "66", "99", "cc", "ff"]);
const brand = (patch: Partial<Brand>): Brand => ({ ...NO_BRAND, ...patch });

const sets = (id: (typeof PRESET_IDS)[number], b: Brand) => {
  const p = brandedPreset(PRESETS[id], b);
  return [
    ["light", p.light.colors, false],
    ["dark", p.dark.colors, false],
    ["light, more contrast", deriveHighContrast(p.light.colors), true],
    ["dark, more contrast", deriveHighContrast(p.dark.colors), true],
  ] as const;
};

describe("known values", () => {
  it("pins Clean's verdicts and NO_BRAND, which no caller can change", () => {
    // Clean's resting surfaces are white and near-white: a light blue fails, a deep blue passes.
    expect(primaryPasses(PRESETS.clean, "#93c5fd")).toBe(false);
    expect(primaryPasses(PRESETS.clean, "#1d4ed8")).toBe(true);
    expect(contrastRatio("#1d4ed8", "#ffffff")).toBeCloseTo(6.7, 1);
    expect(Object.isFrozen(NO_BRAND)).toBe(true);
    expect(brandProblems(PRESETS.clean, NO_BRAND)).toEqual([]);
  });
});

describe.each(PRESET_IDS)("brandedPreset on %s", (id) => {
  const preset = PRESETS[id];

  it("returns the preset itself without a brand, so its CSS stays the same", () => {
    expect(brandedPreset(preset, NO_BRAND)).toBe(preset);
    expect(themeCss(brandedPreset(preset, NO_BRAND))).toBe(themeCss(preset));
  });

  it("refuses white and takes black, colors whose answer does not depend on the formula under test", () => {
    expect(primaryPasses(preset, "#ffffff")).toBe(false);
    expect(primaryPasses(preset, "#000000")).toBe(true);
    expect(brandProblems(preset, brand({ primary: "#ffffff" }))).toEqual(["primary"]);
  });

  it("accepts a primary exactly when it reaches 3:1 on the four resting light surfaces", () => {
    for (const color of FINE) {
      expect(primaryPasses(preset, color), color).toBe(restingLight(preset).every((bg) => contrastRatio(color, bg) >= 3));
    }
  });

  it("derives every other value of an accepted primary so that every pair passes", { timeout: 30_000 }, () => {
    let accepted = 0;
    for (const color of GRID) {
      const passes = primaryPasses(preset, color);
      const problems = brandProblems(preset, brand({ primary: color }));
      expect(problems, color).toEqual(passes ? [] : ["primary"]);
      if (!passes) continue;
      accepted++;
      const branded = brandedPreset(preset, brand({ primary: color }));
      // Answer 3: one color; in light mode it is the accent as chosen.
      expect(branded.light.colors.accent).toBe(color);
      for (const [mode, colors, more] of sets(id, brand({ primary: color }))) {
        expect(contrastFailures(colors, more), `${color} ${mode}`).toEqual([]);
      }
      // Answer 10: the focus ring is the preset's token in every variant.
      expect(branded.light.colors.focus).toBe(preset.light.colors.focus);
      expect(branded.dark.colors.focus).toBe(preset.dark.colors.focus);
    }
    expect(accepted).toBeGreaterThan(50);
  });

  it("takes any secondary color, with header text (the ring inside the header) at 4.5:1, and 7:1 with more contrast", { timeout: 30_000 }, () => {
    for (const color of GRID) {
      expect(brandProblems(preset, brand({ secondary: color })), color).toEqual([]);
      for (const [mode, colors, more] of sets(id, brand({ secondary: color }))) {
        expect(contrastFailures(colors, more), `${color} ${mode}`).toEqual([]);
        const min = more ? 7 : 4.5;
        expect(contrastRatio(colors["on-header"], colors.header), `${color} ${mode}`).toBeGreaterThanOrEqual(min);
        expect(contrastRatio(colors["on-header"], colors["header-hover"]), `${color} ${mode}`).toBeGreaterThanOrEqual(min);
      }
      expect(brandedPreset(preset, brand({ secondary: color })).light.colors.header).toBe(color);
    }
  });

  it("sets one font for body and headings; with none, the preset's own (Editorial keeps its serif headings)", () => {
    for (const font of BRAND_FONTS) {
      const branded = brandedPreset(preset, brand({ font }));
      expect(branded.font).toBe(font);
      expect(branded.headingFont).toBeUndefined();
      expect(themeCss(branded)).not.toContain("--theme-font-heading");
    }
    expect(brandedPreset(preset, brand({ primary: primarySuggestions(preset)[0]!.hex })).headingFont).toBe(preset.headingFont);
  });

  it("offers eight distinct primary suggestions that already pass, none the preset's own accent", () => {
    const suggestions = primarySuggestions(preset);
    expect(suggestions).toHaveLength(8);
    expect(new Set(suggestions.map((s) => s.hex)).size).toBe(8);
    for (const s of suggestions) {
      expect(primaryPasses(preset, s.hex), s.id).toBe(true);
      expect(s.hex).not.toBe(preset.light.colors.accent);
    }
  });

  it("suggests, for a failing primary, the nearest color that passes", () => {
    const light = "#b6dbff";
    expect(primaryPasses(preset, light)).toBe(false);
    const fixed = suggestPrimary(preset, light)!;
    expect(primaryPasses(preset, fixed)).toBe(true);
    expect(suggestPrimary(preset, "azul")).toBeNull();
  });
});

describe("brandProblems and usableBrand", () => {
  it("names malformed values by role, and a page drops only those", () => {
    const preset = PRESETS.clean;
    const bad = { primary: "#FFFFFF", secondary: "navy", font: "source-serif-4" } as unknown as Brand;
    expect(brandProblems(preset, bad).sort()).toEqual(["font", "primary", "secondary"]);
    const good = { primary: "#1d4ed8", secondary: "#1f2a44", font: "inter" } as const;
    expect(usableBrand(preset, { ...good, secondary: "#12345" })).toEqual({
      brand: { ...good, secondary: null },
      dropped: ["secondary"],
    });
    expect(usableBrand(preset, good)).toEqual({ brand: good, dropped: [] });
  });

  it("offers eight header suggestions", () => {
    expect(new Set(secondarySuggestions().map((s) => s.hex)).size).toBe(8);
  });
});

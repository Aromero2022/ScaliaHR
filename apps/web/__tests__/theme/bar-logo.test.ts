import { describe, expect, it } from "vitest";
import { barLogoVariant } from "@/lib/theme/bar-logo";
import { brandedPreset } from "@/lib/theme/brand";
import { contrastRatio } from "@/lib/theme/contrast";
import { themeCss } from "@/lib/theme/css";
import { deriveHighContrast } from "@/lib/theme/high-contrast";
import { PRESETS } from "@/lib/theme/presets";
import { PRESET_IDS } from "@/lib/theme/tokens";

/**
 * D18 (PR 7e-2a, the user's answer 2 of PR 7e-2): the top bar shows the logo for dark backgrounds when its color
 * takes white text better than black, in each of the four modes, whatever the mode is called. themeCss() writes the
 * answer of each rule as --theme-bar-logo-light and --theme-bar-logo-dark.
 */

const bars = (css: string) =>
  [...css.matchAll(/--theme-header:(#[0-9a-f]{6});[^}]*?--theme-bar-logo-light:(block|none);--theme-bar-logo-dark:(block|none);/g)].map(
    ([, header, light, dark]) => ({ header: header!, light: light!, dark: dark! }),
  );

describe("barLogoVariant (PR 7e-2a)", () => {
  it("picks the logo by the bar's color: white, black and the tie", () => {
    expect(barLogoVariant("#ffffff")).toBe("light");
    expect(barLogoVariant("#000000")).toBe("dark");
    expect(barLogoVariant("#1f2a44")).toBe("dark");
    expect(barLogoVariant("#f5f5f4")).toBe("light");
    // Mid gray: the ratio with white and with black are nearly equal; the variant follows the larger one.
    for (const gray of ["#757575", "#767676", "#777777", "#787878"]) {
      expect(barLogoVariant(gray), gray).toBe(contrastRatio(gray, "#ffffff") >= contrastRatio(gray, "#000000") ? "dark" : "light");
    }
  });

  it.each(PRESET_IDS)("%s: each of the four modes writes the variant of its own bar, and one logo shows", (id) => {
    const preset = PRESETS[id];
    const modes = [
      preset.light.colors.header,
      preset.dark.colors.header,
      deriveHighContrast(preset.light.colors, preset.contrastOverrides?.light).header,
      deriveHighContrast(preset.dark.colors, preset.contrastOverrides?.dark).header,
    ];
    const written = bars(themeCss(preset));
    expect(written).toHaveLength(9);
    for (const rule of written) {
      expect(modes, rule.header).toContain(rule.header);
      const dark = barLogoVariant(rule.header) === "dark";
      expect(rule, rule.header).toEqual({ header: rule.header, light: dark ? "none" : "block", dark: dark ? "block" : "none" });
    }
  });

  it("follows a navy bar the tenant chose (the secondary color), in the light mode too", () => {
    const css = themeCss(brandedPreset(PRESETS.clean, { primary: null, secondary: "#1f2a44", font: null }));
    const light = bars(css)[0]!;
    expect(light).toEqual({ header: "#1f2a44", light: "none", dark: "block" });
  });
});

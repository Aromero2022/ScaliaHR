import type { CSSProperties } from "react";
import { paintedColors } from "./glass-variant";
import { COLOR_TOKENS, type ColorSet, FONT_STACKS, RADIUS_TOKENS, SHADOW_TOKENS, type ThemePreset } from "./tokens";

// D18 (Phase 11, PR 7d): a theme drawn inside a box of the page, by giving the
// box its own --theme-* variables. Its own module since PR 7g-3, for the
// editor's preview and the assistant's samples.

/** The --theme-* variables of one mode on the preview's own box: every token, so nothing of the page's theme leaks in. */
export function previewStyle(colors: ColorSet, sans: string, heading: string, scheme: "light" | "dark"): CSSProperties {
  const vars: Record<string, string> = { colorScheme: scheme, "--theme-font-sans": sans, "--theme-font-heading": heading };
  for (const token of COLOR_TOKENS) vars[`--theme-${token}`] = colors[token];
  return vars as CSSProperties;
}

/** PR 7g-3: a whole style in one mode, with its corners and shadows too, which are what tells some styles apart. */
export function sampleStyle(preset: ThemePreset, mode: "light" | "dark"): CSSProperties {
  const vars: Record<string, string> = {};
  for (const token of RADIUS_TOKENS) vars[`--theme-radius-${token}`] = preset.radius[token];
  for (const token of SHADOW_TOKENS) vars[`--theme-shadow-${token}`] = preset[mode].shadows[token];
  return {
    ...previewStyle(paintedColors(preset, mode), FONT_STACKS[preset.font], FONT_STACKS[preset.headingFont ?? preset.font], mode),
    ...vars,
  } as CSSProperties;
}

// D40 — renders a preset as the --theme-* variables that globals.css maps to
// the Tailwind utilities. Every value is checked against a strict format first:
// a theme is data, never a stylesheet (D18), and in Phase 11 tenant values go
// through this same function.
import { barLogoVariant } from "./bar-logo";
import { paintedColors } from "./glass-variant";
import { deriveHighContrast } from "./high-contrast";
import {
  COLOR_TOKENS,
  type ColorSet,
  FONT_STACKS,
  type FontId,
  RADIUS_TOKENS,
  type RadiusSet,
  SHADOW_TOKENS,
  type ShadowSet,
  TRANSLUCENT_TOKENS,
  type ThemePreset,
} from "./tokens";

const OPAQUE = /^#[0-9a-f]{6}$/i;
const TRANSLUCENT = /^#[0-9a-f]{6}([0-9a-f]{2})?$/i;
const LENGTH = /^(0|\d{1,3}(\.\d{1,4})?(rem|px))$/;
const SHADOW = /^(inset )?-?\d{1,3}(px)?( -?\d{1,3}(px)?){1,3} #[0-9a-f]{6}([0-9a-f]{2})?$/i;

export class ThemeValueError extends Error {}

function check(name: string, value: string, format: RegExp): string {
  if (typeof value !== "string" || !format.test(value)) {
    throw new ThemeValueError(`invalid theme value for ${name}: ${JSON.stringify(value)}`);
  }
  return value;
}

function colorVars(colors: ColorSet): string {
  const vars = COLOR_TOKENS.map((token) => {
    const format = TRANSLUCENT_TOKENS.includes(token) ? TRANSLUCENT : OPAQUE;
    return `--theme-${token}:${check(token, colors[token], format)};`;
  }).join("");
  // PR 7e-2a (D18): which of the tenant's two logos the top bar shows in this mode, from the bar's color
  // (bar-logo.ts); globals.css reads them on data-bar-logo. The header was checked above.
  const dark = barLogoVariant(colors.header) === "dark";
  return `${vars}--theme-bar-logo-light:${dark ? "none" : "block"};--theme-bar-logo-dark:${dark ? "block" : "none"};`;
}

function shadowVars(shadows: ShadowSet): string {
  return SHADOW_TOKENS.map((token) => {
    const value = shadows[token];
    // A value that is not text is refused here, before split() could throw a TypeError.
    if (typeof value !== "string") check(`shadow-${token}`, value, SHADOW);
    value.split(", ").forEach((part) => check(`shadow-${token}`, part, SHADOW));
    return `--theme-shadow-${token}:${value};`;
  }).join("");
}

// Own keys only: "toString" or "constructor" are not fonts.
const isFontId = (id: string): id is FontId => Object.hasOwn(FONT_STACKS, id);

function fontStack(id: string): string {
  if (!isFontId(id)) throw new ThemeValueError(`unknown font: ${JSON.stringify(id)}`);
  return FONT_STACKS[id];
}

function radiusVars(radius: RadiusSet): string {
  return RADIUS_TOKENS.map((token) => `--theme-radius-${token}:${check(`radius-${token}`, radius[token], LENGTH)};`).join("");
}

/**
 * CSS for one preset: light by default, dark for data-theme="dark" (or
 * "system" with a dark OS), high contrast for data-contrast="more" (or "auto"
 * with prefers-contrast: more). Later rules win where both apply.
 * PR 7f-3: light and dark are the preset's painted colors (Glass's «Intenso» corrects some); high contrast is
 * derived from the preset's own, so it is the same in every variant.
 */
export function themeCss(preset: ThemePreset): string {
  const font = `--theme-font-sans:${fontStack(preset.font)};`;
  // Only a preset with its own heading font sets the variable; headings fall back to the body's.
  const heading = preset.headingFont === undefined ? "" : `--theme-font-heading:${fontStack(preset.headingFont)};`;
  const light = `color-scheme:light;${colorVars(paintedColors(preset, "light"))}${shadowVars(preset.light.shadows)}`;
  const dark = `color-scheme:dark;${colorVars(paintedColors(preset, "dark"))}${shadowVars(preset.dark.shadows)}`;
  const moreLight = colorVars(deriveHighContrast(preset.light.colors, preset.contrastOverrides?.light));
  const moreDark = colorVars(deriveHighContrast(preset.dark.colors, preset.contrastOverrides?.dark));
  return [
    `:root{${font}${heading}${radiusVars(preset.radius)}${light}}`,
    `:root[data-theme="dark"]{${dark}}`,
    `@media (prefers-color-scheme:dark){:root[data-theme="system"]{${dark}}}`,
    `:root[data-contrast="more"]{${moreLight}}`,
    `:root[data-contrast="more"][data-theme="dark"]{${moreDark}}`,
    `@media (prefers-color-scheme:dark){:root[data-contrast="more"][data-theme="system"]{${moreDark}}}`,
    `@media (prefers-contrast:more){:root[data-contrast="auto"]{${moreLight}}:root[data-contrast="auto"][data-theme="dark"]{${moreDark}}}`,
    `@media (prefers-contrast:more) and (prefers-color-scheme:dark){:root[data-contrast="auto"][data-theme="system"]{${moreDark}}}`,
  ].join("\n");
}

// D40 — Clean, the default theme, and what the server renders on <html>.
// D18 (PR 7c): the root layout renders the tenant's published preset, which
// page-theme.ts (server only) chooses; this module keeps to Clean, so the
// client bundle carries no other preset.
import { themeCss } from "./css";
import { clean } from "./presets/clean";
import type { PresetId } from "./tokens";

export const DEFAULT_PRESET = clean;
export const DEFAULT_THEME_CSS = themeCss(clean);

/** Attributes the server renders on <html>; the boot script may replace the last two. */
export const DEFAULT_THEME_ATTRIBUTES = {
  "data-preset": clean.id,
  "data-theme": "system",
  "data-contrast": "auto",
} as const;

export type ThemeAttributes = Omit<typeof DEFAULT_THEME_ATTRIBUTES, "data-preset"> & { "data-preset": PresetId };

/** DEFAULT_THEME_ATTRIBUTES with the page's preset. */
export function themeAttributes(presetId: PresetId): ThemeAttributes {
  return { ...DEFAULT_THEME_ATTRIBUTES, "data-preset": presetId };
}

export { THEME_BOOT_SCRIPT } from "./boot-script";

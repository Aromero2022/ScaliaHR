import { CONTRAST_MODES, THEME_MODES } from "@/lib/theme/tokens";

// D18, D40 (PR 7h-1): a person's display preferences, as the browser and the
// server share them. Each list is also a CHECK of user_display_preferences
// (integration/display-preferences.test.ts compares them), and the default is
// what a person who chose nothing sees: what their device asks for and, for the
// font size and the density (PR 7h-2), 100 % and the comfortable paddings.

/** «Según mi equipo» or «Reducir siempre»: there is no value that turns off what the device asks for. */
export const REDUCE_MODES = ["system", "reduce"] as const;

/** PR 7h-2: 100, 112.5 and 125 % of the page's text; globals.css has the values. */
export const FONT_SIZES = ["normal", "large", "extra_large"] as const;

/** PR 7h-2: how much room tables, cards and sections leave around their content; globals.css has the values. */
export const DENSITIES = ["comfortable", "compact"] as const;

export type DisplayPreferences = {
  theme: (typeof THEME_MODES)[number];
  contrast: (typeof CONTRAST_MODES)[number];
  motion: (typeof REDUCE_MODES)[number];
  transparency: (typeof REDUCE_MODES)[number];
  fontSize: (typeof FONT_SIZES)[number];
  density: (typeof DENSITIES)[number];
};

export const DEFAULT_DISPLAY_PREFERENCES: Readonly<DisplayPreferences> = {
  theme: "system",
  contrast: "auto",
  motion: "system",
  transparency: "system",
  fontSize: "normal",
  density: "comfortable",
};

export type DisplayAttributes = {
  "data-theme": DisplayPreferences["theme"];
  "data-contrast": DisplayPreferences["contrast"];
  "data-motion"?: "reduce";
  "data-transparency"?: "reduce";
  "data-font-size"?: Exclude<DisplayPreferences["fontSize"], "normal">;
  "data-density"?: Exclude<DisplayPreferences["density"], "comfortable">;
};

/**
 * What the root layout puts on <html>, so the first paint is already the person's. Motion and transparency are named
 * only when the person reduces them: without the attribute, the media queries of globals.css follow the device. The font
 * size and the density are named only when they are not the default, which is what the CSS has without the attribute.
 */
export function displayAttributes(preferences: DisplayPreferences): DisplayAttributes {
  return {
    "data-theme": preferences.theme,
    "data-contrast": preferences.contrast,
    ...(preferences.motion === "reduce" ? { "data-motion": "reduce" as const } : {}),
    ...(preferences.transparency === "reduce" ? { "data-transparency": "reduce" as const } : {}),
    ...(preferences.fontSize !== "normal" ? { "data-font-size": preferences.fontSize } : {}),
    ...(preferences.density !== "comfortable" ? { "data-density": preferences.density } : {}),
  };
}

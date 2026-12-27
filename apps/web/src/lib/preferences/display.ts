import { CONTRAST_MODES, THEME_MODES } from "@/lib/theme/tokens";

// D18, D40 (PR 7h-1): a person's display preferences, as the browser and the
// server share them. Each list is also a CHECK of user_display_preferences
// (integration/display-preferences.test.ts compares them), and the default is
// what a person who chose nothing sees: what their device asks for.

/** «Según mi equipo» or «Reducir siempre»: there is no value that turns off what the device asks for. */
export const REDUCE_MODES = ["system", "reduce"] as const;

export type DisplayPreferences = {
  theme: (typeof THEME_MODES)[number];
  contrast: (typeof CONTRAST_MODES)[number];
  motion: (typeof REDUCE_MODES)[number];
  transparency: (typeof REDUCE_MODES)[number];
};

export const DEFAULT_DISPLAY_PREFERENCES: Readonly<DisplayPreferences> = {
  theme: "system",
  contrast: "auto",
  motion: "system",
  transparency: "system",
};

export type DisplayAttributes = {
  "data-theme": DisplayPreferences["theme"];
  "data-contrast": DisplayPreferences["contrast"];
  "data-motion"?: "reduce";
  "data-transparency"?: "reduce";
};

/**
 * What the root layout puts on <html>, so the first paint is already the person's. Motion and transparency are named
 * only when the person reduces them: without the attribute, the media queries of globals.css follow the device.
 */
export function displayAttributes(preferences: DisplayPreferences): DisplayAttributes {
  return {
    "data-theme": preferences.theme,
    "data-contrast": preferences.contrast,
    ...(preferences.motion === "reduce" ? { "data-motion": "reduce" as const } : {}),
    ...(preferences.transparency === "reduce" ? { "data-transparency": "reduce" as const } : {}),
  };
}

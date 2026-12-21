import { contrastRatio } from "./contrast";

// D18 (Phase 11, PR 7e-2a, the user's answer 2 of PR 7e-2): which logo the
// top bar shows, from the bar's own color in each of the four modes (light,
// dark, and their high-contrast forms), never from the mode's name: a bar that
// takes white text better than black is a dark bar, and shows the logo for
// dark backgrounds. themeCss() writes the answer of each mode as two variables
// (--theme-bar-logo-light and --theme-bar-logo-dark), so the browser picks
// the logo with the rest of the theme, before any script runs. No server-only:
// the editor asks the same question of its preview.

/** "light": the logo for light backgrounds; "dark": the logo for dark backgrounds. */
export type BarLogoVariant = "light" | "dark";

/** The logo the bar of this color shows. A tie goes to the dark one, as white text would. */
export function barLogoVariant(header: string): BarLogoVariant {
  return contrastRatio(header, "#ffffff") >= contrastRatio(header, "#000000") ? "dark" : "light";
}

import type { FilePurpose } from "@scaliahr/storage";

/**
 * D18 (Phase 11, PR 7e-1): the images a theme version names, as the user
 * decided on 2026-12-21 (answer 6): the two logos and the login's background
 * here; the favicon comes in PR 7e-2, the banner in PR 8 and Glass's
 * background in PR 7f. Each space stores a file of one purpose (D75), in the
 * column of theme_versions with its name. No zod and no server module: the
 * editor imports this.
 * PR 7e-2a: the favicon joins them (the column favicon_file_id), between the
 * logos and the background, as the editor shows them.
 * PR 7f-2: and Glass's background (the column glass_background_file_id), last.
 * A version of any preset may name one; only a published Glass shows it.
 */
export const THEME_IMAGE_SPACES = ["logo_light", "logo_dark", "favicon", "login_background", "glass_background"] as const;
export type ThemeImageSpace = (typeof THEME_IMAGE_SPACES)[number];

export const SPACE_PURPOSE = {
  logo_light: "logo",
  logo_dark: "logo",
  favicon: "favicon",
  login_background: "login_background",
  glass_background: "glass_background",
} as const satisfies Record<ThemeImageSpace, FilePurpose>;

/**
 * PR 7g-1 (the user's answer 13 of 2026-12-25): the shape, width over height,
 * the crop's frame starts with. The backgrounds start as a computer's screen
 * (16:9) and can take another; a logo starts whole; the favicon is square, by
 * its purpose's own limits (PURPOSE_LIMITS).
 */
export const SPACE_START_RATIO: Readonly<Partial<Record<ThemeImageSpace, number>>> = {
  login_background: 16 / 9,
  glass_background: 16 / 9,
};

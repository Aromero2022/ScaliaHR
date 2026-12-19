// D18 (Phase 11, PR 7c): what «Tema» sends to its Server Actions, checked
// with zod (.strict(): a key the screen does not send is refused) before
// anything else reads it. The preset is one of PRESET_IDS, the same list the
// database's CHECK holds (theme_versions_preset_check). The browser imports
// only the types (zod in the browser trips the CSP); the actions import the
// schemas.
//
// PR 7d: the brand values. A color is #rrggbb in lowercase, the format of the
// database's CHECK (theme_versions_primary_format, _secondary_format); the
// font one of BRAND_FONTS (theme_versions_font_check); null keeps the
// preset's own. Whether the primary color reaches 3:1 is not zod's: the
// server checks it with brandProblems() and the database with its CHECK.
import { z } from "zod";
import { BRAND_FONTS, BRAND_HEX, type BrandFontId } from "./brand";
import { PRESET_IDS, type PresetId } from "./tokens";

const id = z.guid();
const brandHex = z.string().regex(BRAND_HEX).nullable();
/** A timestamptz as Postgres writes it as text, to the microsecond (the draft the screen showed). */
const updatedAt = z.string().regex(/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}(?::?\d{2})?)$/);

/** The draft the screen showed: its id and the updated_at it read. */
export interface ThemeDraftRefInput {
  id: string;
  updatedAt: string;
}

export interface SaveThemeDraftInput {
  /** Null: the screen had no draft, so the save starts one. */
  draft: ThemeDraftRefInput | null;
  presetId: PresetId;
  loginBrand: boolean;
  /** Null: the preset's own. */
  primary: string | null;
  secondary: string | null;
  font: BrandFontId | null;
}

export interface RestoreThemeVersionInput {
  versionId: string;
  /** The published version the screen showed; null when the tenant used Clean. */
  publishedId: string | null;
}

export interface ResetThemeInput {
  publishedId: string;
}

/**
 * What every action of «Tema» answers. Here and not in actions.ts: the editor receives the actions as props
 * (PR 7d) and imports nothing of that module, not even a type, so no client module reaches theme-admin.ts and the
 * presets it checks a brand against (D40, __tests__/theme/theme-style.test.ts).
 */
export type ThemeActionResult = { success: true; data: { message: string } } | { success: false; error: string };

export const ThemeDraftRef: z.ZodType<ThemeDraftRefInput> = z.object({ id, updatedAt }).strict();

export const SaveThemeDraft: z.ZodType<SaveThemeDraftInput> = z
  .object({
    draft: z.object({ id, updatedAt }).strict().nullable(),
    presetId: z.enum(PRESET_IDS),
    loginBrand: z.boolean(),
    primary: brandHex,
    secondary: brandHex,
    font: z.enum(BRAND_FONTS).nullable(),
  })
  .strict();

export const RestoreThemeVersion: z.ZodType<RestoreThemeVersionInput> = z
  .object({ versionId: id, publishedId: id.nullable() })
  .strict();

export const ResetTheme: z.ZodType<ResetThemeInput> = z.object({ publishedId: id }).strict();

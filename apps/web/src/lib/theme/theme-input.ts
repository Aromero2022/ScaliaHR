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
//
// PR 7e-1: «Quitar» an image, and the draft the upload route names in its
// query. The schemas are checked against their types with `satisfies`: what
// each one gives must still be a T, and it keeps its own zod type (a
// `z.ZodType<T>` annotation hid it behind T).
import { z } from "zod";
import { BRAND_FONTS, BRAND_HEX, type BrandFontId } from "./brand";
import { GLASS_VARIANTS, type GlassVariant } from "./glass-variant";
import { THEME_IMAGE_SPACES, type ThemeImageSpace } from "./image-spaces";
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
  /** PR 7f-3: the variant of Glass, sent and kept whatever the preset. */
  glassVariant: GlassVariant;
}

export interface PublishThemeInput extends ThemeDraftRefInput {
  /**
   * PR 7g-3: the published version the screen showed, null for none: another person's publication since then is refused,
   * not replaced. The assistant always sends it, and «Tema» too since PR 7g-4; left out, nothing is compared.
   */
  publishedId?: string | null;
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
export type ThemeActionResult =
  | { success: true; data: { message: string } }
  // PR 7e-1: `stale` when the screen showed a version that changed since; the editor then offers to load it again.
  | { success: false; error: string; stale?: true };

/**
 * The draft as an image write left it: the editor keeps it as the draft it shows (no reload, PR 7e-1). PR 7e-2a:
 * the reference the next write sends back (its id and updatedAt), with the version the screen says.
 */
export interface ThemeDraftStamp extends ThemeDraftRefInput {
  version: number;
}

/**
 * PR 7g-3: what a save of the draft answers: the draft as it is now too, so the assistant's next step, or its
 * publishing, sends that reference back without loading the page.
 */
export type ThemeSaveResult = { success: true; data: { message: string; draft: ThemeDraftStamp } } | Extract<ThemeActionResult, { success: false }>;

/** An image the draft names, with a signed link for this session (FILE_LINK_TTL_SECONDS). */
export interface ThemeImageView {
  fileId: string;
  sha256: string;
  width: number;
  height: number;
  url: string;
}

/** What the upload route and «Quitar» answer: the draft as it is now, and the space's image (null once removed). */
export type ThemeImageActionResult =
  | { success: true; data: { message: string; draft: ThemeDraftStamp; image: ThemeImageView | null } }
  | { success: false; error: string; stale?: true };

export interface RemoveThemeImageInput {
  /** Null: the screen had no draft, so «Quitar» starts one from the published version, without that image. */
  draft: ThemeDraftRefInput | null;
  space: ThemeImageSpace;
}

export const ThemeDraftRef = z.object({ id, updatedAt }).strict() satisfies z.ZodType<ThemeDraftRefInput>;

export const SaveThemeDraft = z
  .object({
    draft: ThemeDraftRef.nullable(),
    presetId: z.enum(PRESET_IDS),
    loginBrand: z.boolean(),
    primary: brandHex,
    secondary: brandHex,
    font: z.enum(BRAND_FONTS).nullable(),
    glassVariant: z.enum(GLASS_VARIANTS),
  })
  .strict() satisfies z.ZodType<SaveThemeDraftInput>;

export const PublishTheme = ThemeDraftRef.extend({ publishedId: id.nullable().optional() }).strict() satisfies z.ZodType<PublishThemeInput>;

export const RestoreThemeVersion = z
  .object({ versionId: id, publishedId: id.nullable() })
  .strict() satisfies z.ZodType<RestoreThemeVersionInput>;

export const ResetTheme = z.object({ publishedId: id }).strict() satisfies z.ZodType<ResetThemeInput>;

export const ThemeImageSpaceParam = z.enum(THEME_IMAGE_SPACES) satisfies z.ZodType<ThemeImageSpace>;

export const RemoveThemeImage = z
  .object({ draft: ThemeDraftRef.nullable(), space: ThemeImageSpaceParam })
  .strict() satisfies z.ZodType<RemoveThemeImageInput>;

/**
 * The upload route's query: the draft the screen showed (`draft` and `updatedAt`), or nothing when it had none.
 * One without the other, or any other key, is refused.
 */
export const ThemeImageQuery = z.union([
  z.object({}).strict().transform(() => null),
  z
    .object({ draft: id, updatedAt })
    .strict()
    .transform(({ draft, updatedAt }): ThemeDraftRefInput => ({ id: draft, updatedAt })),
]) satisfies z.ZodType<ThemeDraftRefInput | null>;

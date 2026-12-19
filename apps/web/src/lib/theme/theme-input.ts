// D18 (Phase 11, PR 7c): what «Tema» sends to its Server Actions, checked
// with zod (.strict(): a key the screen does not send is refused) before
// anything else reads it. The preset is one of PRESET_IDS, the same list the
// database's CHECK holds (theme_versions_preset_check). The browser imports
// only the types (zod in the browser trips the CSP); the actions import the
// schemas.
import { z } from "zod";
import { PRESET_IDS, type PresetId } from "./tokens";

const id = z.guid();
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
}

export interface RestoreThemeVersionInput {
  versionId: string;
  /** The published version the screen showed; null when the tenant used Clean. */
  publishedId: string | null;
}

export interface ResetThemeInput {
  publishedId: string;
}

export const ThemeDraftRef: z.ZodType<ThemeDraftRefInput> = z.object({ id, updatedAt }).strict();

export const SaveThemeDraft: z.ZodType<SaveThemeDraftInput> = z
  .object({
    draft: z.object({ id, updatedAt }).strict().nullable(),
    presetId: z.enum(PRESET_IDS),
    loginBrand: z.boolean(),
  })
  .strict();

export const RestoreThemeVersion: z.ZodType<RestoreThemeVersionInput> = z
  .object({ versionId: id, publishedId: id.nullable() })
  .strict();

export const ResetTheme: z.ZodType<ResetThemeInput> = z.object({ publishedId: id }).strict();

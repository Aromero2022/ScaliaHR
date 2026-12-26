import type { BrandFontId } from "./brand";
import { DEFAULT_GLASS_VARIANT, type GlassVariant } from "./glass-variant";
import type { PresetId } from "./tokens";

// D18 (Phase 11): what the editor of «Tema» holds before it is saved. Its own
// module since PR 7g-3, so the assistant starts from the same values and tells
// a change by the same rule. No server-only: both run in the browser, and the
// assistant's page starts from it on the server.

/** The brand values as stored: null keeps the preset's own. */
export interface ThemeBrandValues {
  primary: string | null;
  secondary: string | null;
  font: BrandFontId | null;
}

export interface ThemeForm extends ThemeBrandValues {
  presetId: PresetId;
  loginBrand: boolean;
  glassVariant: GlassVariant;
}

const CLEAN_FORM: ThemeForm = { presetId: "clean", loginBrand: false, primary: null, secondary: null, font: null, glassVariant: DEFAULT_GLASS_VARIANT };

/** The form of a saved version, or Clean's for a company without one. */
export function formOf(saved: ThemeForm | null): ThemeForm {
  if (!saved) return CLEAN_FORM;
  const { presetId, loginBrand, primary, secondary, font, glassVariant } = saved;
  return { presetId, loginBrand, primary, secondary, font, glassVariant };
}

/** By CLEAN_FORM's keys, which its type holds complete: a field added to the form is compared too. */
export const sameForm = (a: ThemeForm, b: ThemeForm): boolean => (Object.keys(CLEAN_FORM) as (keyof ThemeForm)[]).every((field) => a[field] === b[field]);

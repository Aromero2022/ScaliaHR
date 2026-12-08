// D65 (Phase 11, PR 4a): the locales and the label fallback, without zod, so a
// client component can import them: zod v4 runs `new Function` when it builds
// an object schema, which the CSP (script-src without 'unsafe-eval') refuses.
export const PICKLIST_LOCALES = ["es-MX", "en-US"] as const;
export type PicklistLocale = (typeof PICKLIST_LOCALES)[number];
/** es-MX is required for every picklist and value, and every label falls back to it. */
export const FALLBACK_LOCALE: PicklistLocale = "es-MX";

export type Labels = Partial<Record<PicklistLocale, string>>;

/** The label in the locale, else es-MX, else the code itself (never empty). */
export function labelIn(labels: Labels, locale: PicklistLocale, fallback: string): string {
  return labels[locale] ?? labels[FALLBACK_LOCALE] ?? fallback;
}

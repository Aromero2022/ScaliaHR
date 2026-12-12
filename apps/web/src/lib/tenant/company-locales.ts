// D68 (Phase 11, PR 6a): the company's languages, without zod, so the form (a
// client component) can import them: zod v4 runs `new Function` when it builds
// an object schema, which the CSP (script-src without 'unsafe-eval') refuses
// and reports (as lib/picklists/labels.ts, D65).

/** The languages of the company's emails (D66, PR 5g): the two the platform's texts are written in. */
export const COMPANY_LOCALES = ["es", "en"] as const;
export type CompanyLocale = (typeof COMPANY_LOCALES)[number];

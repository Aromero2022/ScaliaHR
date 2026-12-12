// D68 (Phase 11, PR 6a): «Configuración de la empresa», the tenant's time zone
// and language (system_configurations platform.timezone and platform.locale).
// The input's rules (zod), the list of zones the screen offers and the
// transport (D58); the browser imports only its types, and the languages from
// company-locales.ts (zod in the browser trips the CSP). Reading is
// company-settings-read.ts and writing company-settings-admin.ts, both server
// only. The database's guard (20261222000200) checks the same rules again on
// every write, the platform's included.
import { z } from "zod";
import { canonicalTimeZone } from "@/lib/format/dates";
import { messages } from "@/lib/i18n/es-MX";
import { COMPANY_LOCALES, type CompanyLocale } from "./company-locales";

const t = messages.companySettings.errors;

/** The two rows and their keys in system_configurations. */
export const COMPANY_SETTING_KEYS = { timeZone: "platform.timezone", locale: "platform.locale" } as const;

export { COMPANY_LOCALES, type CompanyLocale } from "./company-locales";

/**
 * Zones Intl knows and this Postgres does not, left out of the list (D68).
 * Empty with Node 22's ICU and the local Postgres' tz database;
 * __tests__/integration/company-settings.test.ts sends Intl's zones through
 * the database's guard and fails unless the ones it refuses are exactly these,
 * so a new one is added here and a stale one taken out.
 */
export const POSTGRES_UNKNOWN: ReadonlySet<string> = new Set<string>();

let zones: readonly string[] | null = null;

/**
 * The zones the screen offers: the canonical IANA names Intl knows (the ones
 * canonicalTimeZone gives, D42), in the Area/Location form (no abbreviation,
 * no "UTC"), sorted, minus POSTGRES_UNKNOWN.
 */
export function companyTimeZones(): readonly string[] {
  zones ??= Intl.supportedValuesOf("timeZone")
    .filter((zone) => zone.includes("/") && canonicalTimeZone(zone) === zone && !POSTGRES_UNKNOWN.has(zone))
    .sort();
  return zones;
}

let zoneSet: ReadonlySet<string> | null = null;

/**
 * Whether the screen offers the zone. A new zone must be one of the list
 * (company-settings-admin.ts checks it); the stored zone need not be: a
 * value the guard accepts and the list leaves out (Etc/GMT+5, Etc/UTC) stays
 * as it is when only the language is saved.
 */
export function isOfferedZone(zone: string): boolean {
  zoneSet ??= new Set(companyTimeZones());
  return zoneSet.has(zone);
}

/**
 * A zone Intl knows, in its canonical name ("america/mexico_city" is sent as
 * "America/Mexico_City"). Whether it is a new zone, and so must be offered,
 * only the stored value tells: company-settings-admin.ts decides it.
 */
const CompanyTimeZone = z
  .string({ message: t.invalidTimeZone })
  .max(64, { message: t.invalidTimeZone })
  .transform((value, ctx) => {
    const zone = canonicalTimeZone(value);
    if (!zone) {
      ctx.addIssue({ code: "custom", message: t.invalidTimeZone });
      return z.NEVER;
    }
    return zone;
  });

const CompanyLocaleSchema = z.enum(COMPANY_LOCALES, { message: t.invalidLocale });

/** What «Configuración de la empresa» sends: both settings, nothing else. */
export const UpdateCompanySettings = z.object({ timeZone: CompanyTimeZone, locale: CompanyLocaleSchema }).strict();
export type UpdateCompanySettingsInput = z.infer<typeof UpdateCompanySettings>;

/** The settings as stored. */
export interface CompanySettings {
  timeZone: string;
  locale: CompanyLocale;
}

/** The first zod message the person can read, or the generic one. */
export function companySettingsInputError(error: z.ZodError): string {
  const message = error.issues[0]?.message;
  return message === t.invalidTimeZone || message === t.invalidLocale ? message : t.invalidInput;
}

/**
 * D58: the two settings as they travel to another instance, as configuration
 * by key. The receiving side reads them with PortableCompanySettings (the
 * screen's rules for a new zone and a language) and writes them through the
 * same guard.
 */
/** A package sets the zone, so it names one the screen offers (the rule of a new zone). */
const OfferedTimeZone = CompanyTimeZone.refine(isOfferedZone, { message: t.invalidTimeZone });

export const PortableCompanySettings = z
  .object({ [COMPANY_SETTING_KEYS.timeZone]: OfferedTimeZone, [COMPANY_SETTING_KEYS.locale]: CompanyLocaleSchema })
  .strict();
/** The package's type, read from its schema so the two never drift. */
export type PortableCompanySettings = z.output<typeof PortableCompanySettings>;

export function toPortableCompanySettings(settings: CompanySettings): PortableCompanySettings {
  return { [COMPANY_SETTING_KEYS.timeZone]: settings.timeZone, [COMPANY_SETTING_KEYS.locale]: settings.locale };
}

import { describe, expect, it } from "vitest";
import { canonicalTimeZone } from "@/lib/format/dates";
import { messages } from "@/lib/i18n/es-MX";
import {
  COMPANY_LOCALES,
  PortableCompanySettings,
  UpdateCompanySettings,
  companySettingsInputError,
  companyTimeZones,
  isOfferedZone,
  toPortableCompanySettings,
} from "@/lib/tenant/company-settings";

/**
 * D68 (Phase 11, PR 6a): what the server and the browser share for
 * «Configuración de la empresa»: the zone list, the input's zod (.strict(),
 * canonicalTimeZone, es or en) and D58's transport. The database's guard and
 * every listed zone through it: __tests__/integration/company-settings.test.ts.
 */

const e = messages.companySettings.errors;

describe("companyTimeZones (D68)", () => {
  it("offers canonical IANA names in the Area/Location form, sorted, without abbreviations or UTC", () => {
    const zones = companyTimeZones();
    expect(zones.length).toBeGreaterThan(300);
    expect([...zones]).toEqual([...zones].sort());
    expect(new Set(zones).size).toBe(zones.length);
    for (const zone of zones) {
      expect(zone, zone).toContain("/");
      expect(canonicalTimeZone(zone), zone).toBe(zone);
    }
    for (const out of ["UTC", "EST", "GMT", "CET", "US/Eastern", "Etc/UTC"]) {
      expect(zones, out).not.toContain(out);
    }
    expect(zones).toContain("America/Mexico_City");
    expect(companyTimeZones()).toBe(zones);
  });
});

describe("UpdateCompanySettings (D68)", () => {
  it("takes a zone Intl knows and es or en, and sends another name of a zone by its canonical name", () => {
    expect(UpdateCompanySettings.parse({ timeZone: "America/Mexico_City", locale: "es" })).toEqual({ timeZone: "America/Mexico_City", locale: "es" });
    expect(UpdateCompanySettings.parse({ timeZone: "america/mexico_city", locale: "en" })).toEqual({ timeZone: "America/Mexico_City", locale: "en" });
    const eastern = UpdateCompanySettings.parse({ timeZone: "US/Eastern", locale: "es" }).timeZone;
    expect(eastern).toBe(canonicalTimeZone("US/Eastern"));
    expect(companyTimeZones()).toContain(eastern);
    // A zone the list leaves out passes zod: only the stored value tells whether it is a change, and a new zone
    // must be offered (company-settings-admin.ts; __tests__/integration/company-settings-actions.test.ts).
    for (const zone of ["Etc/GMT+5", "Etc/UTC", "UTC"]) {
      const sent = UpdateCompanySettings.parse({ timeZone: zone, locale: "es" }).timeZone;
      expect(sent, zone).toBe(canonicalTimeZone(zone));
      expect(isOfferedZone(sent), zone).toBe(false);
    }
    expect(isOfferedZone("America/Mexico_City")).toBe(true);
  });

  it("refuses an unknown or too long name, another language, and any other field", () => {
    const fails = (input: unknown) => {
      const parsed = UpdateCompanySettings.safeParse(input);
      return parsed.success ? null : companySettingsInputError(parsed.error);
    };
    for (const timeZone of ["Mars/Olympus", "posix/America/Cancun", "", " ", "x".repeat(65), 7, null]) {
      expect(fails({ timeZone, locale: "es" }), String(timeZone)).toBe(e.invalidTimeZone);
    }
    for (const locale of ["fr", "ES", "es-MX", "en-US", "", null]) {
      expect(fails({ timeZone: "America/Mexico_City", locale }), String(locale)).toBe(e.invalidLocale);
    }
    expect(fails({ timeZone: "America/Mexico_City", locale: "es", tenantId: "t" })).toBe(e.invalidInput);
    expect(fails(null)).toBe(e.invalidInput);
    expect(fails("America/Mexico_City")).toBe(e.invalidInput);
  });

  it("names both languages in the screen's texts", () => {
    expect(COMPANY_LOCALES).toEqual(["es", "en"]);
    for (const locale of COMPANY_LOCALES) {
      expect(messages.companySettings.locale.names[locale]).toBeTruthy();
    }
  });
});

describe("D58's transport (D68)", () => {
  it("travels by key and comes back through the same rules", () => {
    const portable = toPortableCompanySettings({ timeZone: "Europe/Madrid", locale: "en" });
    expect(portable).toEqual({ "platform.timezone": "Europe/Madrid", "platform.locale": "en" });
    expect(PortableCompanySettings.parse(JSON.parse(JSON.stringify(portable)))).toEqual(portable);
  });

  it("refuses a package with a zone off the list, another language, a missing or an extra key", () => {
    for (const bad of [
      { "platform.timezone": "UTC", "platform.locale": "es" },
      { "platform.timezone": "Etc/GMT+5", "platform.locale": "es" },
      { "platform.timezone": "Europe/Madrid", "platform.locale": "fr" },
      { "platform.timezone": "Europe/Madrid" },
      { "platform.timezone": "Europe/Madrid", "platform.locale": "es", "company.branding": {} },
      { timeZone: "Europe/Madrid", locale: "es" },
    ]) {
      expect(PortableCompanySettings.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });
});

// D68 (Phase 11, PR 6a): reading «Configuración de la empresa» with the
// session's Supabase client under RLS, per request (React's cache(), never
// across requests): the key admin.manage_company_settings (view or edit) reads
// the two rows (system_configurations_company_select). A read that fails, or a
// row that is missing or not a string, is logged with the request id and said:
// the screen never shows a default it would then save over the tenant's value.
import "server-only";
import { cache } from "react";
import { z } from "zod";
import { safeError } from "@/lib/errors/safe-error";
import { messages } from "@/lib/i18n/es-MX";
import { createClient } from "@/lib/supabase/server";
import { COMPANY_LOCALES, COMPANY_SETTING_KEYS, type CompanyLocale, type CompanySettings } from "./company-settings";

const t = messages.companySettings.errors;

const Rows = z.array(z.object({ key: z.string(), value_json: z.unknown() }));

const isCompanyLocale = (value: unknown): value is CompanyLocale => COMPANY_LOCALES.some((locale) => locale === value);

/**
 * The stored values. The zone is shown as stored even when it is not in the
 * list (a value written before the guard): the screen keeps it selectable so a
 * save of the language alone does not change it.
 */
export type CompanySettingsRead = { settings: CompanySettings; error: null } | { settings: null; error: string };

export const loadCompanySettings = cache(async (): Promise<CompanySettingsRead> => {
  try {
    const supabase = await createClient();
    const { data, error } = await supabase
      .from("system_configurations")
      .select("key, value_json")
      .in("key", [COMPANY_SETTING_KEYS.timeZone, COMPANY_SETTING_KEYS.locale]);
    if (error) throw error;
    const rows = Rows.parse(data);
    const value = (key: string) => rows.find((row) => row.key === key)?.value_json;
    const timeZone = value(COMPANY_SETTING_KEYS.timeZone);
    const locale = value(COMPANY_SETTING_KEYS.locale);
    if (typeof timeZone !== "string" || !isCompanyLocale(locale)) {
      throw new Error(`company settings: missing or malformed rows (${rows.map((row) => row.key).join(", ") || "none"})`);
    }
    return { settings: { timeZone, locale }, error: null };
  } catch (error) {
    return { settings: null, error: await safeError("company_settings.load", error, t.loadError) };
  }
});

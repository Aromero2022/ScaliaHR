"use server";

import { revalidateTag } from "next/cache";
import { currentUserOrError } from "@/lib/auth/current-user";
import { can } from "@/lib/authz/can";
import { safeError } from "@/lib/errors/safe-error";
import { messages } from "@/lib/i18n/es-MX";
import { limitWrite } from "@/lib/rate-limit";
import { getClaims } from "@/lib/supabase/claims";
import { UpdateCompanySettings, companySettingsInputError } from "@/lib/tenant/company-settings";
import { updateCompanySettings, type CompanySettingsScope } from "@/lib/tenant/company-settings-admin";
import { tenantTimeZoneTag } from "@/lib/tenant/get-tenant-time-zone";

// D68 (Phase 11, PR 6a): «Configuración de la empresa». In D64's order: a
// write token (D28), zod (.strict(): a zone Intl knows in its canonical name
// and es or en), a session of the tenant with AAL2, can() for
// admin.manage_company_settings (edit), then
// lib/tenant/company-settings-admin.ts writes the changed rows and their audit
// entry in one transaction (a new zone must be one the screen offers; RLS
// asks the same key and AAL2 again; the guard the same rules). An unexpected
// failure carries the request id (D27), a refusal its own text.
//
// After the commit, when the zone changed, the tenant's cached zone (D42) is
// revalidated in this process; another web process (D36) shows the old zone
// for at most 60 s (D68 decision 4, TENANT_TIME_ZONE_REVALIDATE_SECONDS). That
// revalidation renders the page again in this action's response (D59, PR 7),
// so the screen does not keep it: it loads in full after a saved zone
// (fullReload), and no other action revalidates (no-mounted-revalidation.test.ts).

const t = messages.companySettings;
const e = t.errors;

export type CompanySettingsActionResult =
  | { success: true; data: { changed: boolean; timeZoneChanged: boolean; message: string } }
  | { success: false; error: string };

/** The session's scope when it may change the settings, or the text that says why not. */
async function authorize(): Promise<{ ok: CompanySettingsScope; error?: never } | { ok?: never; error: string }> {
  try {
    const claims = await getClaims();
    if (!claims?.tenantId) return { error: e.noSession };
    if (claims.aal !== "aal2") return { error: e.needsMfa };
    const { user, error } = await currentUserOrError();
    if (error) return { error };
    if (!user) return { error: e.noSession };
    const { allowed } = await can(user.id, "admin.manage_company_settings", "edit");
    if (!allowed) return { error: e.noPermission };
    // AAL2 was read from the claims above: the scope carries it to RLS (requesting_aal2()).
    return { ok: { userId: claims.userId, tenantId: claims.tenantId, aal: "aal2" } };
  } catch (error) {
    return { error: await safeError("company_settings.authorize", error, e.saveError) };
  }
}

export async function updateCompanySettingsAction(input: unknown): Promise<CompanySettingsActionResult> {
  const limited = await limitWrite();
  if (limited) return { success: false, error: limited };
  const parsed = UpdateCompanySettings.safeParse(input);
  if (!parsed.success) return { success: false, error: companySettingsInputError(parsed.error) };
  const auth = await authorize();
  if (auth.error !== undefined) return { success: false, error: auth.error };
  const written = await updateCompanySettings(auth.ok, parsed.data);
  if (!written.success) return written;
  const { changed, timeZoneChanged } = written.data;
  if (timeZoneChanged) {
    try {
      revalidateTag(tenantTimeZoneTag(auth.ok.tenantId));
    } catch (error) {
      // The save is committed: the cache expires on its own (D68 decision 4). Logged with the request id, not said.
      await safeError("company_settings.revalidate", error, e.saveError);
    }
  }
  return { success: true, data: { changed, timeZoneChanged, message: changed ? t.saved : t.unchanged } };
}

// D68 (Phase 11, PR 6a): the write of «Configuración de la empresa». It runs
// through prisma_app with the session's claims and its AAL2 (asSession): the
// policy of 20261222000200 asks admin.manage_company_settings (edit) and
// requesting_aal2() for the UPDATE of platform.timezone and platform.locale,
// prisma_app holds UPDATE of value_json and updated_at only, and the guard
// refuses a zone or a language outside its rule (config.invalid_time_zone,
// config.invalid_locale). The two rows are locked, the changed ones written,
// and the audit entry (COMPANY_SETTINGS_UPDATED, the old and the new value of
// each changed key) shares the transaction: a refused write leaves neither the
// change nor its entry. Nothing is inserted or deleted: every tenant has both
// rows (20261222000200 and create-tenant.ts).
import "server-only";
import { safeError } from "@/lib/errors/safe-error";
import { canonicalTimeZone } from "@/lib/format/dates";
import { messages } from "@/lib/i18n/es-MX";
import { auditContext, errorText, sqlState, type Tx } from "@/lib/rbp/session-write";
import { asSession, type SessionScope } from "@/lib/workflows/engine";
import { COMPANY_SETTING_KEYS, isOfferedZone, type UpdateCompanySettingsInput } from "./company-settings";

const t = messages.companySettings.errors;

/** A session of the tenant that passed AAL2 (the action read it from the claims). */
export type CompanySettingsScope = SessionScope & { aal: "aal2" };

export type CompanySettingsResult<T> = { success: true; data: T } | { success: false; error: string };

/** A refusal the app itself decides, with the text the person reads. */
class CompanySettingsRefusal extends Error {
  constructor(readonly userMessage: string) {
    super(userMessage);
    this.name = "CompanySettingsRefusal";
  }
}

const GUARD_CODES = ["config.invalid_time_zone", "config.invalid_locale", "config.identity_frozen"] as const;

/** What each guard code says to the person; a new code must say something. */
const GUARD_TEXT = {
  "config.invalid_time_zone": t.invalidTimeZone,
  "config.invalid_locale": t.invalidLocale,
  // An identity column changed: a forged call or a bug, never a person's edit.
  "config.identity_frozen": t.invalidInput,
} satisfies Record<(typeof GUARD_CODES)[number], string>;

/** What the person reads for a failed save; every failure is logged with the request id (D27) and its code or SQLSTATE. */
async function companySettingsError(event: string, error: unknown): Promise<string> {
  if (error instanceof CompanySettingsRefusal) return safeError(event, error, error.userMessage);
  const text = errorText(error);
  const code = GUARD_CODES.find((c) => new RegExp(`(^|[^a-z_.])${c.replace(".", "\\.")}\\b`).test(text));
  if (code) return safeError(`${event}.${code}`, error, GUARD_TEXT[code]);
  const state = sqlState(error);
  // The policy refused: the key or AAL2, lost since the action checked them.
  if (state === "42501") return safeError(`${event}.${state}`, error, t.noPermission);
  return safeError(event, error, t.saveError);
}

type Key = (typeof COMPANY_SETTING_KEYS)[keyof typeof COMPANY_SETTING_KEYS];

async function audit(tx: Tx, tenantId: string, diff: Record<string, unknown>): Promise<void> {
  const { ip, userAgent } = await auditContext();
  // The tenant and the actor are NULL: write_audit_log takes both from the session's claims, never from its caller.
  await tx.$queryRaw`
    SELECT public.write_audit_log(NULL::uuid, NULL::uuid, 'COMPANY_SETTINGS_UPDATED', 'company_settings', ${tenantId},
      ${JSON.stringify(diff)}::jsonb, ${ip}::inet, ${userAgent}::text)::text AS id`;
}

/**
 * Saves the time zone and the language. Nothing is written, and nothing is
 * audited, when both already are as asked. `timeZoneChanged` tells the action
 * to revalidate the tenant's cached zone (D42) once the transaction committed.
 */
export async function updateCompanySettings(
  scope: CompanySettingsScope,
  input: UpdateCompanySettingsInput,
): Promise<CompanySettingsResult<{ changed: boolean; timeZoneChanged: boolean }>> {
  try {
    const data = await asSession(scope, async (tx) => {
      // FOR UPDATE reads only the rows the UPDATE policy lets this session change: none without the key (edit) or AAL2.
      const rows = await tx.$queryRaw<{ key: string; value: string | null }[]>`
        SELECT c.key, c.value_json #>> '{}' AS value
        FROM public.system_configurations c
        WHERE c.tenant_id = ${scope.tenantId}::uuid
          AND c.key IN (${COMPANY_SETTING_KEYS.timeZone}, ${COMPANY_SETTING_KEYS.locale})
        ORDER BY c.key
        FOR UPDATE`;
      if (rows.length === 0) throw new CompanySettingsRefusal(t.noPermission);
      const stored = (key: Key) => {
        const row = rows.find((r) => r.key === key);
        // A tenant without the row: the migration and create-tenant.ts write both, so this is a bug, never a guess.
        if (!row) throw new Error(`company settings: no ${key} row for tenant ${scope.tenantId}`);
        return row.value;
      };
      const wanted: Record<Key, string> = {
        [COMPANY_SETTING_KEYS.timeZone]: input.timeZone,
        [COMPANY_SETTING_KEYS.locale]: input.locale,
      };
      // A zone stored under another name of the same zone (Asia/Kolkata, where Intl's canonical name is
      // Asia/Calcutta) is not a change: a save of the language alone never renames it.
      const same = (key: Key, before: string | null, after: string) =>
        before === after || (key === COMPANY_SETTING_KEYS.timeZone && before !== null && canonicalTimeZone(before) === after);
      const changes = (Object.keys(wanted) as Key[])
        .map((key) => ({ key, before: stored(key), after: wanted[key] }))
        .filter((change) => !same(change.key, change.before, change.after));
      if (changes.length === 0) return { changed: false, timeZoneChanged: false };
      // A new zone is one the screen offers; the stored one may be any the guard accepts (it is not a change).
      if (changes.some(({ key, after }) => key === COMPANY_SETTING_KEYS.timeZone && !isOfferedZone(after))) {
        throw new CompanySettingsRefusal(t.invalidTimeZone);
      }

      for (const { key, after } of changes) {
        // updated_at is the guard's (now()); the value is stored as a JSON string.
        const updated = await tx.$executeRaw`
          UPDATE public.system_configurations SET value_json = to_jsonb(${after}::text)
          WHERE tenant_id = ${scope.tenantId}::uuid AND key = ${key}`;
        // Zero rows means the policy hid the row (the key or AAL2 lost): an error, never a silent no-op.
        if (updated !== 1) throw new CompanySettingsRefusal(t.noPermission);
      }
      await audit(
        tx,
        scope.tenantId,
        Object.fromEntries(changes.map(({ key, before, after }) => [key, { before, after }])),
      );
      return { changed: true, timeZoneChanged: changes.some((change) => change.key === COMPANY_SETTING_KEYS.timeZone) };
    });
    return { success: true, data };
  } catch (error) {
    return { success: false, error: await companySettingsError("company_settings.update", error) };
  }
}

// D68 (Phase 11 PR 6e-3): HR removes a person's factors of MFA, in the
// «Cuentas de usuario» tool, so they enroll a new one. The Server Action
// (user-accounts/mfa-reset/actions.ts) checks the write token (limitWrite),
// zod, AAL2 and can() first; this module asks the database, as the session
// (prisma_app with the session's claims):
// 1. mfa_factors_reset(): the key at edit, AAL2, the tenant, the person's
//    population and every refusal of D68 (reset.*, the same checks as the
//    temporary password's and the link's, then reset.no_factors,
//    reset.in_progress and the 24 h rule), then the factors and the sessions
//    removed and MFA_FACTORS_RESET written, in one transaction. No privileged
//    key, no Auth admin API: the deletes run in SQL as postgres.
// 2. After the commit, a notice to each Owner (notifyOwnersOfReset, PR 6e-1)
//    and, when the person has a real address, an email to them; both are
//    enqueued by the web and sent by the worker, with no link and nothing of
//    the factors. A person without a real address reads the notice at their
//    next sign-in (sign-in-notice.ts).
// HR's answer holds the person's name and whether each notice went, never the
// address.
import "server-only";
import { z } from "zod";
import { enqueueEmail } from "@/lib/email";
import { safeError } from "@/lib/errors/safe-error";
import { messages } from "@/lib/i18n/es-MX";
import { reportError } from "@/lib/log/report";
import { requestContext } from "@/lib/log/request-context";
import { auditContext, errorText, sqlState } from "@/lib/rbp/session-write";
import { asSession, type SessionScope } from "@/lib/workflows/engine";
import { notifyOwnersOfReset } from "./temporary-password-admin";

const t = messages.mfaReset;

/** A session of the tenant that passed AAL2 (the action read it from the claims). */
export type MfaResetScope = SessionScope & { aal: "aal2" };

export interface MfaResetDone {
  personName: string;
  /** false when a notice to an Owner could not be enqueued (or no Owner has an email): HR tells them. */
  ownersNotified: boolean;
  /** false when the person has a real address and their email could not be enqueued: HR tells them. */
  personNotified: boolean;
}

export type MfaResetResult = { success: true; data: MfaResetDone } | { success: false; error: string };

export type MfaResetCode = keyof typeof t.errors.codes;

/** The refusal the database's check raised (P0001, the code as the message), or null. */
export function mfaResetCode(error: unknown): MfaResetCode | null {
  if (sqlState(error) !== "P0001") return null;
  const found = /^(?:ERROR:\s*)?(reset\.[a-z_]+)$/.exec(errorText(error).trim());
  return found && Object.hasOwn(t.errors.codes, found[1]!) ? (found[1] as MfaResetCode) : null;
}

// What the function answered, read inside the transaction: only its shape, so nothing about a notice can undo a
// reset. The notices' contract (packages/email) checks the names and the addresses after the commit, and a notice
// it refuses is reported and answers false.
const ResetRow = z
  .object({
    factors_removed: z.number().int().min(1),
    sessions_ended: z.number().int().min(0),
    person_name: z.string(),
    employee_id: z
      .string()
      .nullable()
      .transform((id) => id?.trim() || null),
    actor_name: z.string(),
    owner_emails: z.array(z.string()),
    person_email: z.string().nullable(),
  })
  .strict();

/** The person's email after the commit: true when it was enqueued; a failure is reported (without the address). */
async function notifyPerson(tenantId: string, to: string): Promise<boolean> {
  try {
    await enqueueEmail({ template: "account_mfa_reset", tenantId, to, data: {} });
    return true;
  } catch (error) {
    reportError("mfa_reset.person_notice_failed", error, await requestContext());
    return false;
  }
}

/** Steps 1 and 2 above, after the action's checks. */
export async function resetMfa(scope: MfaResetScope, personId: string): Promise<MfaResetResult> {
  let row: z.infer<typeof ResetRow>;
  try {
    const { ip, userAgent } = await auditContext();
    row = await asSession(scope, async (tx) => {
      const rows = await tx.$queryRaw<unknown[]>`
        SELECT factors_removed, sessions_ended, person_name, employee_id, actor_name, owner_emails, person_email
        FROM public.mfa_factors_reset(${personId}::uuid, ${ip}::inet, ${userAgent}::text)`;
      if (rows.length !== 1) throw new Error(`mfa_factors_reset answered ${rows.length} rows`);
      return ResetRow.parse(rows[0]);
    });
  } catch (error) {
    if (sqlState(error) === "42501") return { success: false, error: await safeError("mfa_reset.42501", error, t.errors.noPermission) };
    const code = mfaResetCode(error);
    if (code) return { success: false, error: await safeError(`mfa_reset.${code}`, error, t.errors.codes[code]) };
    return { success: false, error: await safeError("mfa_reset", error, t.errors.error) };
  }

  // After the commit: the reset stands as recorded whatever happens to the notices.
  const [ownersNotified, personNotified] = await Promise.all([
    notifyOwnersOfReset(scope.tenantId, row.owner_emails, {
      event: "mfa_reset",
      personName: row.person_name,
      employeeId: row.employee_id,
      actorName: row.actor_name,
    }),
    row.person_email === null ? Promise.resolve(true) : notifyPerson(scope.tenantId, row.person_email),
  ]);
  return { success: true, data: { personName: row.person_name, ownersNotified, personNotified } };
}

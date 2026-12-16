// D68 (Phase 11 PR 6e-1, decision 15): HR's temporary password for a person
// with no email of their own (an address under @accounts.invalid), in the
// «Cuentas de usuario» tool. The Server Action (user-accounts/reset/actions.ts)
// checks the token, zod, AAL2 and can() first, and hands this module the one
// function that sets a password in Auth (auth-admin.ts), so that module keeps
// a single importer.
//
// In order, as the architect's review of 6e-1 laid it out (two transactions:
// Auth's own trigger writes account_security_states while it sets the password,
// so no transaction of ours may stay open across the call):
// 1. The tenant's policy and time zone, read before anything changes.
// 2. temporary_password_prepare(): the key at edit, AAL2, the tenant, the
//    person's population and every refusal of D68 (reset.*); it locks the
//    person and leaves this actor's pending mark, and commits.
// 3. Auth's admin API sets the password; Auth closes every session itself.
// 4. temporary_password_set(): the same checks again, and proof that Auth
//    changed the password after this actor's mark; it writes
//    USER_PASSWORD_RESET (never the password), the required change, the
//    24-hour expiry and the unlock, in one transaction.
// 5. When 3 or 4 fails, temporary_password_abandon() writes the outcome
//    (refused, unknown or not_recorded) and clears the mark, while this
//    actor's mark is under two minutes old; when it is not, nothing is
//    written and that is reported.
// 6. After the commit, a notice to each Owner, enqueued by the web and sent
//    by the worker, with no password and no link. A failure is reported and
//    HR reads that it was not sent.
// The password goes back to HR once, in the answer, and to nothing else: no
// table, log, audit entry or email holds it.
import "server-only";
import { z } from "zod";
import { enqueueEmail } from "@/lib/email";
import { safeError } from "@/lib/errors/safe-error";
import { formatInstant } from "@/lib/format/dates";
import { messages } from "@/lib/i18n/es-MX";
import { reportError } from "@/lib/log/report";
import { requestContext } from "@/lib/log/request-context";
import { auditContext, errorText, sqlState } from "@/lib/rbp/session-write";
import { getTenantTimeZone } from "@/lib/tenant/get-tenant-time-zone";
import { asSession, type SessionScope } from "@/lib/workflows/engine";
import { sessionPasswordPolicy } from "./login-policy";
import { effectivePasswordPolicy, type PasswordPolicy } from "./password-policy";
import { temporaryPassword } from "./temporary-password";

const t = messages.temporaryPassword.errors;

/** A session of the tenant that passed AAL2 (the action read it from the claims). */
export type TemporaryPasswordScope = SessionScope & { aal: "aal2" };

/** What auth-admin.ts' setAuthUserPassword answers; the action passes it in. */
export type AuthPasswordSetter = (
  authUid: string,
  password: string,
  policy: PasswordPolicy,
) => Promise<{ ok: true } | { ok: false; outcome: "refused" | "unknown" | "not_configured"; status: number | null }>;

export interface TemporaryPasswordCreated {
  /** Shown once to HR; never stored, logged or sent anywhere else. */
  temporaryPassword: string;
  personName: string;
  /** When it expires, in the tenant's time zone. */
  expiresAt: string;
  /** false when a notice to an Owner could not be enqueued (or no Owner has an email): HR tells them. */
  ownersNotified: boolean;
}

export type TemporaryPasswordResult = { success: true; data: TemporaryPasswordCreated } | { success: false; error: string };

export type ResetCode = keyof typeof t.codes;

/** The refusal the database's check of the reset raised (P0001, the code as the message), or null. */
export function resetCode(error: unknown): ResetCode | null {
  if (sqlState(error) !== "P0001") return null;
  const found = /^(?:ERROR:\s*)?(reset\.[a-z_]+)$/.exec(errorText(error).trim());
  return found && Object.hasOwn(t.codes, found[1]!) ? (found[1] as ResetCode) : null;
}

const SetRow = z
  .object({
    audit_id: z.guid(),
    expires_at: z.date(),
    unlocked: z.boolean(),
    person_name: z.string().trim().min(1),
    employee_id: z.string().nullable(),
    actor_name: z.string().trim().min(1),
    owner_emails: z.array(z.string()),
  })
  .strict();
type SetRow = z.infer<typeof SetRow>;

/** A refused or failed step, as HR reads it: the database's own refusal, or the step's message, with the request id. */
async function failure(event: string, error: unknown, fallback: string): Promise<string> {
  if (sqlState(error) === "42501") return safeError(`${event}.42501`, error, t.noPermission);
  const code = resetCode(error);
  if (code) return safeError(`${event}.${code}`, error, t.codes[code]);
  return safeError(event, error, fallback);
}

// No retry: a first call that committed and lost its answer would make a second one fail (the mark is gone),
// and HR would read that a reset in force was not recorded. HR makes another one instead (reset.in_progress
// keeps the two apart for two minutes).
async function recordSet(scope: TemporaryPasswordScope, personId: string, ip: string | null, userAgent: string | null): Promise<SetRow> {
  return asSession(scope, async (tx) => {
    const rows = await tx.$queryRaw<unknown[]>`
      SELECT audit_id, expires_at, unlocked, person_name, employee_id, actor_name, owner_emails
      FROM public.temporary_password_set(${personId}::uuid, ${ip}::inet, ${userAgent}::text)`;
    if (rows.length !== 1) throw new Error(`temporary_password_set answered ${rows.length} rows`);
    return SetRow.parse(rows[0]);
  });
}

/** Writes the outcome of an attempt that did not end in a temporary password; a failure is reported, never thrown. */
async function abandon(
  scope: TemporaryPasswordScope,
  personId: string,
  outcome: "refused" | "unknown" | "not_recorded",
  ip: string | null,
  userAgent: string | null,
): Promise<void> {
  try {
    const rows = await asSession(scope, (tx) => tx.$queryRaw<{ abandoned: boolean }[]>`
      SELECT public.temporary_password_abandon(${personId}::uuid, ${outcome}::text, ${ip}::inet, ${userAgent}::text) AS abandoned`);
    // No mark of this actor under two minutes old: the attempt's outcome went unaudited, so the log has it.
    if (rows[0]?.abandoned !== true) {
      reportError("temporary_password.abandon_unrecorded", new Error("no recent mark of this actor to clear"), await requestContext(), {
        outcome,
      });
    }
  } catch (error) {
    reportError("temporary_password.abandon_failed", error, await requestContext(), { outcome });
  }
}

/**
 * D68 (PR 6e-1): a notice to each Owner, enqueued after the commit (no password, no link). True when every one
 * was enqueued and there was at least one; a failure is reported with the event and never thrown. PR 6e-2 sends
 * it for HR's link too (reset-link-admin.ts), and PR 6e-3 for a reset of the factors of MFA (mfa-reset-admin.ts).
 */
export async function notifyOwnersOfReset(
  tenantId: string,
  ownerEmails: readonly string[],
  data: {
    event: "temporary_password_set" | "changed_after_reset" | "reset_link_requested" | "mfa_reset";
    personName: string;
    employeeId: string | null;
    actorName: string | null;
  },
): Promise<boolean> {
  // After a commit: whatever fails here is reported and answers false, so the reset or the change stands as recorded.
  try {
    const ctx = await requestContext();
    if (ownerEmails.length === 0) {
      reportError("temporary_password.no_owner_email", new Error("no Owner of the tenant has an email to notify"), ctx, { event: data.event });
      return false;
    }
    const sent = await Promise.allSettled(
      ownerEmails.map((to) => enqueueEmail({ template: "account_password_reset_notice", tenantId, to, data })),
    );
    const failed = sent.filter((result): result is PromiseRejectedResult => result.status === "rejected");
    for (const result of failed) reportError("temporary_password.owner_notice_failed", result.reason, ctx, { event: data.event });
    return failed.length === 0;
  } catch (error) {
    reportError("temporary_password.owner_notice_failed", error, {}, { event: data.event });
    return false;
  }
}

/** Steps 1-6 above, after the action's checks. */
export async function setTemporaryPassword(
  scope: TemporaryPasswordScope,
  personId: string,
  setPassword: AuthPasswordSetter,
): Promise<TemporaryPasswordResult> {
  let policy: PasswordPolicy;
  let timeZone: string;
  let password: string;
  let authUid: string;
  try {
    [policy, { timeZone }] = await Promise.all([
      sessionPasswordPolicy({ userId: scope.userId }).then(effectivePasswordPolicy),
      getTenantTimeZone(scope.tenantId),
    ]);
    password = temporaryPassword(policy);
    authUid = await asSession(scope, async (tx) => {
      const rows = await tx.$queryRaw<{ auth_uid: unknown }[]>`
        SELECT public.temporary_password_prepare(${personId}::uuid)::text AS auth_uid`;
      return z.guid().parse(rows[0]?.auth_uid);
    });
  } catch (error) {
    return { success: false, error: await failure("temporary_password.prepare", error, t.error) };
  }

  const { ip, userAgent } = await auditContext();
  const set = await setPassword(authUid, password, policy);
  if (!set.ok && set.outcome !== "unknown") {
    // Auth refused it, or the server has no key: nothing changed.
    await abandon(scope, personId, "refused", ip, userAgent);
    const reason = new Error(`Auth admin ${set.outcome}${set.status === null ? "" : ` (${set.status})`}`);
    return { success: false, error: await safeError(`temporary_password.auth_${set.outcome}`, reason, t.error) };
  }

  let row: SetRow;
  try {
    row = await recordSet(scope, personId, ip, userAgent);
  } catch (error) {
    // Auth set it but the record failed: HR makes another one. No answer from Auth and no proof of a change: unknown.
    await abandon(scope, personId, set.ok ? "not_recorded" : "unknown", ip, userAgent);
    return { success: false, error: await safeError("temporary_password.set", error, set.ok ? t.notRecorded : t.unknown) };
  }

  const ownersNotified = await notifyOwnersOfReset(scope.tenantId, row.owner_emails, {
    event: "temporary_password_set",
    personName: row.person_name,
    employeeId: row.employee_id,
    actorName: row.actor_name,
  });
  return {
    success: true,
    data: {
      temporaryPassword: password,
      personName: row.person_name,
      expiresAt: formatInstant(row.expires_at, timeZone),
      ownersNotified,
    },
  };
}

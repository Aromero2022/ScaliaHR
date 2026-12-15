// D68 (Phase 11 PR 6b-2, item 4): the change of the person's own password, for
// «Cambiar contraseña» in «Mi perfil» and for the required change. One Server
// Action serves both pages (app/password-change/actions.ts) and does steps 1-3
// in its own body; this module does the rest.
//
// In order:
// 1. The person's own session (no id in the input: the person's own rule, no
//    can()), and on a step token the step's own refusal of a suspended tenant.
// 2. Its own limiter (password_change, fail closed), per person in their tenant.
// 3. zod .strict() on the input. Here, from 4 on: the confirmation must match.
// 4. The MFA step first: a step token never changes the password, and AAL2
//    when the account has a verified factor (Auth refuses the change at AAL1
//    then: insufficient_aal).
// 5. The tenant's policy over the platform's floor (password-policy.ts), read
//    for this request. A failed read refuses the change (D45: fail closed).
// 6. Auth checks the current password (require_current_password) and sets the
//    new one; Auth's own floor and limits apply too.
// 7. The other sessions of the person end (signOut scope 'others'); Auth also
//    revokes them when the password changes. The current one is kept.
// 8. account_password_change_recorded() and the audit entry PASSWORD_CHANGED, in
//    one transaction as the session's account: the only path that clears a
//    required change (a static test holds it to this module).
// 9. refreshSession(), so the cookie carries a token issued after the change:
//    without the claim password_change_required, the next page reads the tenant.
//    The form then loads that page in full. If the refresh fails, the session
//    ends here and the person signs in with the new password.
// The passwords never reach a log, an audit entry or the answer.
//
// D68 (PR 6d-2): resetOwnPassword is the same path for a session that began
// with a reset link (claims.passwordReset): no current password (step 6 sets
// the new one alone; Auth allows it in that session), and step 8 calls
// account_password_reset_completed() instead, which also unlocks the account
// (6d-1) and writes PASSWORD_RESET_COMPLETED itself, only from that session.
//
// D68 (PR 6e-1): after HR's temporary password (must_change_reason 'reset'),
// step 8 also writes PASSWORD_CHANGED_AFTER_RESET, which names HR's entry, and
// the Owners get a notice after the commit (no password, no link).
import "server-only";
import { z } from "zod";
import { safeError } from "@/lib/errors/safe-error";
import { messages } from "@/lib/i18n/es-MX";
import { reportError } from "@/lib/log/report";
import { requestContext } from "@/lib/log/request-context";
import { auditContext } from "@/lib/rbp/session-write";
import type { SessionClaims } from "@/lib/supabase/claims";
import { createClient } from "@/lib/supabase/server";
import { sessionPasswordPolicy } from "./login-policy";
import { passwordChangeAuthFailure } from "./messages";
import { effectivePasswordPolicy, newPasswordSchema, passwordRuleCodes, type PasswordPolicy, type PasswordRule } from "./password-policy";
import { inAccountScope, sessionAccount, type AccountTenant } from "./session-tenant";
import { notifyOwnersOfReset } from "./temporary-password-admin";

const t = messages.passwordChange;

/** account_password_change_recorded()'s row (D68, PR 6e-1): the reset's fields only after HR's temporary password. */
const ChangeRecorded = z
  .object({
    recorded: z.boolean(),
    reset_entry: z.guid().nullable(),
    person_name: z.string().nullable(),
    employee_id: z.string().nullable(),
    owner_emails: z.array(z.string()).nullable(),
  })
  .strict()
  // After a temporary password the function names the entry and the person together; any other mix is a broken answer.
  .refine((row) => (row.reset_entry === null) === (row.person_name === null), "reset_entry and person_name come together");

/** What the form sends. 256 is a bound on the input; the policy's own maximum is 72 bytes. */
export const PasswordChangeInput = z
  .object({
    currentPassword: z.string().min(1).max(256),
    newPassword: z.string().min(1).max(256),
    confirmPassword: z.string().max(256),
  })
  .strict();

/** D68 (PR 6d-2): what the form sends after a reset link: no current password. */
export const PasswordResetInput = z
  .object({
    newPassword: z.string().min(1).max(256),
    confirmPassword: z.string().max(256),
  })
  .strict();

/** The field an error belongs to, so the form can put it next to the field and move the focus there. */
export type PasswordChangeField = "currentPassword" | "newPassword" | "confirmPassword";

export type PasswordChangeResult =
  | { ok: true; signInAgain: boolean }
  | { ok: false; error: string; field?: PasswordChangeField; rules?: PasswordRule[]; mfaStep?: true; signInAgain?: true };

const fail = (error: string, extra: Omit<Extract<PasswordChangeResult, { ok: false }>, "ok" | "error"> = {}): PasswordChangeResult => ({
  ok: false,
  error,
  ...extra,
});

type NewPassword =
  | ({ kind: "change" } & z.infer<typeof PasswordChangeInput>)
  | ({ kind: "reset"; currentPassword?: undefined } & z.infer<typeof PasswordResetInput>);

/** Steps 4-9, for the session's own account, after the action's session, limiter and zod (steps 1-3). */
export async function changeOwnPassword(claims: SessionClaims, input: z.infer<typeof PasswordChangeInput>): Promise<PasswordChangeResult> {
  return setOwnPassword(claims, { kind: "change", ...input });
}

/** D68 (PR 6d-2): steps 4-9 after a reset link, with no current password, only in the session the link began. */
export async function resetOwnPassword(claims: SessionClaims, input: z.infer<typeof PasswordResetInput>): Promise<PasswordChangeResult> {
  return setOwnPassword(claims, { kind: "reset", ...input });
}

async function setOwnPassword(claims: SessionClaims, input: NewPassword): Promise<PasswordChangeResult> {
  const { currentPassword, newPassword, confirmPassword } = input;
  if (newPassword !== confirmPassword) return fail(t.mismatch, { field: "confirmPassword" });

  // The MFA step comes first (the middleware sends a step token there); never a change from it.
  if (claims.mfaStep) return fail(t.mfaNeeded, { mfaStep: true });

  // A reset only from the session its link began: the hook says so (password_reset), and the database checks the
  // session again when the reset is recorded (account_password_reset_completed).
  if (input.kind === "reset" && !(claims.passwordChange && claims.passwordReset === true && claims.sessionId)) {
    return fail(t.noSession, { signInAgain: true });
  }

  // The session's account, read now and before Auth: a suspended tenant or no active person changes nothing (the
  // action refuses a step token of either already; this holds for any token, one issued before a suspension too).
  let account: AccountTenant | null;
  try {
    account = await sessionAccount(claims);
  } catch (error) {
    return fail(await safeError("auth.password_change_account", error, t.error));
  }
  if (!account || account.suspended) return fail(t.noSession, { signInAgain: true });

  const supabase = await createClient();
  if (claims.aal !== "aal2") {
    const { data: aal, error: aalError } = await supabase.auth.mfa.getAuthenticatorAssuranceLevel();
    if (aalError) return fail(await safeError("auth.password_change_aal", aalError, t.error));
    if (aal?.nextLevel === "aal2" && aal.currentLevel !== "aal2") return fail(t.mfaNeeded, { mfaStep: true });
  }

  let policy: PasswordPolicy;
  try {
    policy = effectivePasswordPolicy(await sessionPasswordPolicy(claims));
  } catch (error) {
    return fail(await safeError("auth.password_change_policy", error, t.error));
  }
  const checked = newPasswordSchema(policy).safeParse(newPassword);
  if (!checked.success) return fail(t.rulesError, { field: "newPassword", rules: passwordRuleCodes(checked.error) });
  if (input.kind === "change" && newPassword === currentPassword) return fail(t.sameAsCurrent, { field: "newPassword" });

  // After a reset link Auth sets the password with no current one (the session began with the link).
  const { error: authError } = await supabase.auth.updateUser(
    input.kind === "change" ? { password: newPassword, current_password: input.currentPassword } : { password: newPassword },
  );
  if (authError) {
    switch (passwordChangeAuthFailure(authError)) {
      case "wrong_current":
        // After a reset link the form has no current password: Auth asking for one is an error of the server.
        if (input.kind === "reset") return fail(await safeError("auth.password_reset_current_required", authError, t.error));
        return fail(t.wrongCurrent, { field: "currentPassword" });
      case "same_password":
        return fail(t.sameAsCurrent, { field: "newPassword" });
      case "weak_password":
        return fail(t.rulesError, { field: "newPassword" });
      case "mfa":
        return fail(t.mfaNeeded, { mfaStep: true });
      case "rate_limited":
        return fail(t.tooManyAttempts);
      case "unknown":
        return fail(await safeError("auth.password_change", authError, t.error));
    }
  }

  // From here the password is changed: a failure below is reported and said, never undone, and never thrown (the
  // form would say «No se pudo cambiar la contraseña» of a password that changed).
  const ctx = await requestContext();
  const othersError = await supabase.auth
    .signOut({ scope: "others" })
    .then(({ error }) => error, (error: unknown) => error);
  if (othersError) reportError("auth.password_change_sign_out_others", othersError, ctx);

  let notRecorded: string | null = null;
  try {
    const { ip, userAgent } = await auditContext();
    if (input.kind === "reset") {
      // D68 (PR 6d-2): clears the required change and the lockout, and writes PASSWORD_RESET_COMPLETED, in one
      // call; it refuses (42501) unless this session began with the link and the password was set in it.
      await inAccountScope(claims, account, async (tx) => {
        const rows = await tx.$queryRaw<{ completed: boolean }[]>`
          SELECT public.account_password_reset_completed(${claims.sessionId}::uuid, ${ip}::inet, ${userAgent}::text) AS completed`;
        if (rows[0]?.completed !== true) throw new Error("the reset was not recorded for the session's account");
      });
    } else {
      const diff = JSON.stringify({ required: claims.passwordChange, others_signed_out: !othersError });
      const recorded = await inAccountScope(claims, account, async (tx) => {
        // recorded false: no active account of the session in its tenant (suspended since the check above), nothing
        // written. D68 (PR 6e-1): after HR's temporary password it also writes PASSWORD_CHANGED_AFTER_RESET and names
        // the Owners to tell.
        const rows = await tx.$queryRaw<unknown[]>`
          SELECT recorded, reset_entry, person_name, employee_id, owner_emails
          FROM public.account_password_change_recorded(${ip}::inet, ${userAgent}::text)`;
        const row = ChangeRecorded.parse(rows[0]);
        if (!row.recorded) throw new Error("the change was not recorded for the session's account");
        // The tenant and the actor are NULL: write_audit_log takes both from the claims.
        await tx.$queryRaw`
          SELECT public.write_audit_log(NULL::uuid, NULL::uuid, 'PASSWORD_CHANGED', 'password', NULL::text, ${diff}::jsonb,
            ${ip}::inet, ${userAgent}::text)::text AS id`;
        return row;
      });
      // After the commit, and never undoing the change: a failure is reported by notifyOwnersOfReset itself.
      if (recorded.reset_entry !== null && recorded.person_name !== null) {
        await notifyOwnersOfReset(account.tenantId, recorded.owner_emails ?? [], {
          event: "changed_after_reset",
          personName: recorded.person_name,
          employeeId: recorded.employee_id,
          actorName: null,
        });
      }
    }
  } catch (error) {
    notRecorded = await safeError(input.kind === "reset" ? "auth.password_reset_record" : "auth.password_change_record", error, t.notRecorded);
  }

  const refreshError = await supabase.auth.refreshSession().then(({ error }) => error, (error: unknown) => error);
  if (refreshError) {
    // The session is not renewed: it ends here, and the person signs in again with the new password.
    reportError("auth.password_change_refresh", refreshError, ctx);
    const localError = await supabase.auth.signOut({ scope: "local" }).then(({ error }) => error, (error: unknown) => error);
    if (localError) reportError("auth.password_change_sign_out_local", localError, ctx);
    return notRecorded ? fail(notRecorded, { signInAgain: true }) : { ok: true, signInAgain: true };
  }
  return notRecorded ? fail(notRecorded) : { ok: true, signInAgain: false };
}

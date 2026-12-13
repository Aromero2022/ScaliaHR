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

const t = messages.passwordChange;

/** What the form sends. 256 is a bound on the input; the policy's own maximum is 72 bytes. */
export const PasswordChangeInput = z
  .object({
    currentPassword: z.string().min(1).max(256),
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

/** Steps 4-9, for the session's own account, after the action's session, limiter and zod (steps 1-3). */
export async function changeOwnPassword(
  claims: SessionClaims,
  { currentPassword, newPassword, confirmPassword }: z.infer<typeof PasswordChangeInput>,
): Promise<PasswordChangeResult> {
  if (newPassword !== confirmPassword) return fail(t.mismatch, { field: "confirmPassword" });

  // The MFA step comes first (the middleware sends a step token there); never a change from it.
  if (claims.mfaStep) return fail(t.mfaNeeded, { mfaStep: true });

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
  if (newPassword === currentPassword) return fail(t.sameAsCurrent, { field: "newPassword" });

  const { error: authError } = await supabase.auth.updateUser({ password: newPassword, current_password: currentPassword });
  if (authError) {
    switch (passwordChangeAuthFailure(authError)) {
      case "wrong_current":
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
    const diff = JSON.stringify({ required: claims.passwordChange, others_signed_out: !othersError });
    await inAccountScope(claims, account, async (tx) => {
      // false: no active account of the session in its tenant (suspended since the check above), nothing written.
      const rows = await tx.$queryRaw<{ recorded: boolean }[]>`SELECT public.account_password_change_recorded() AS recorded`;
      if (rows[0]?.recorded !== true) throw new Error("the change was not recorded for the session's account");
      // The tenant and the actor are NULL: write_audit_log takes both from the claims.
      await tx.$queryRaw`
        SELECT public.write_audit_log(NULL::uuid, NULL::uuid, 'PASSWORD_CHANGED', 'password', NULL::text, ${diff}::jsonb,
          ${ip}::inet, ${userAgent}::text)::text AS id`;
    });
  } catch (error) {
    notRecorded = await safeError("auth.password_change_record", error, t.notRecorded);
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

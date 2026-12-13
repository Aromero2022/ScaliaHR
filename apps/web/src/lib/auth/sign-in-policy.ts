// D68 (Phase 11 PR 6b-2, decision 8): at sign-in through the app, a password
// that meets Auth's floor but not the tenant's policy marks the account
// (must_change_password, reason 'policy') and the person changes it before going
// on. The password is only checked here, never stored or logged. A direct
// sign-in to Auth skips this check; expiry still applies there (the hook).
//
// After signInWithPassword, in the same Server Action:
// - A token that already carries password_change_required needs nothing more.
// - The policy is read for the session's account. If the read fails, the check
//   uses the platform's floor alone and the failure is logged (the person is
//   not kept out because the policy could not be read).
// - Below the policy: account_require_password_change('policy') and the audit
//   entry PASSWORD_CHANGE_REQUIRED {reason: 'policy'} in one transaction, then
//   refreshSession(), so the token carries the claim before any page loads. If
//   the mark or the refresh fails, the session ends here (fail closed): a
//   password below the policy never opens the tenant's data. So does a session
//   whose claims cannot be read right after the sign-in.
// Nothing here ends another session (adjustment b): those get the claim at
// their next token.
import "server-only";
import { safeError } from "@/lib/errors/safe-error";
import { messages } from "@/lib/i18n/es-MX";
import { reportError } from "@/lib/log/report";
import { requestContext } from "@/lib/log/request-context";
import { auditContext } from "@/lib/rbp/session-write";
import { getClaims } from "@/lib/supabase/claims";
import { createClient } from "@/lib/supabase/server";
import { sessionPasswordPolicy } from "./login-policy";
import { effectivePasswordPolicy, failedPasswordRules, type PasswordPolicy } from "./password-policy";
import { inAccountScope, sessionAccount } from "./session-tenant";

export type SignInPolicyResult = { passwordChange: boolean } | { error: string };

export async function checkSignInPassword(password: string): Promise<SignInPolicyResult> {
  const supabase = await createClient();
  const failClosed = async (event: string, error: unknown) => {
    const signOutError = await supabase.auth.signOut({ scope: "local" }).then(({ error }) => error, (error: unknown) => error);
    if (signOutError) reportError("auth.sign_in_policy_sign_out", signOutError, await requestContext());
    return { error: await safeError(event, error, messages.passwordChange.signInError) };
  };

  // Right after a sign-in that succeeded: no claims means the session cannot be read, and it is not kept.
  const claims = await getClaims();
  if (!claims) return failClosed("auth.sign_in_policy_claims", new Error("no claims after the sign-in"));
  if (claims.passwordChange) return { passwordChange: true };

  let tenantPolicy: PasswordPolicy | null = null;
  try {
    tenantPolicy = await sessionPasswordPolicy(claims);
  } catch (error) {
    reportError("auth.sign_in_policy_read", error, await requestContext());
  }
  if (failedPasswordRules(password, effectivePasswordPolicy(tenantPolicy)).length === 0) return { passwordChange: false };

  try {
    const account = await sessionAccount(claims);
    // No active account, or a suspended tenant: no tenant data to open, so nothing to mark.
    if (!account || account.suspended) return { passwordChange: false };
    const { ip, userAgent } = await auditContext();
    const marked = await inAccountScope(claims, account, async (tx) => {
      const rows = await tx.$queryRaw<{ marked: boolean }[]>`SELECT public.account_require_password_change('policy') AS marked`;
      if (rows[0]?.marked !== true) return false;
      await tx.$queryRaw`
        SELECT public.write_audit_log(NULL::uuid, NULL::uuid, 'PASSWORD_CHANGE_REQUIRED', 'password', NULL::text,
          '{"reason":"policy"}'::jsonb, ${ip}::inet, ${userAgent}::text)::text AS id`;
      return true;
    });
    if (!marked) return { passwordChange: false };
  } catch (error) {
    return failClosed("auth.sign_in_policy_mark", error);
  }

  const { error: refreshError } = await supabase.auth.refreshSession();
  if (refreshError) return failClosed("auth.sign_in_policy_refresh", refreshError);
  return { passwordChange: true };
}

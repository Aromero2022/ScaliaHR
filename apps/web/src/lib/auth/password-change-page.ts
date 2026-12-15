// D68 (Phase 11 PR 6b-2): what the two pages of the change of password share
// («Cambiar contraseña» in «Mi perfil» and the required change). Server only:
// the tenant's policy is read and turned into text here, in the page, and
// never travels in a Server Action's answer.
import "server-only";
import { redirect } from "next/navigation";
import { formatInstant } from "@/lib/format/dates";
import { messages } from "@/lib/i18n/es-MX";
import { reportError } from "@/lib/log/report";
import { requestContext } from "@/lib/log/request-context";
import type { SessionClaims } from "@/lib/supabase/claims";
import { createClient } from "@/lib/supabase/server";
import { getTenantTimeZone } from "@/lib/tenant/get-tenant-time-zone";
import { sessionPasswordPolicy } from "./login-policy";
import { mfaStepFor } from "./mfa-policy";
import { safeNextPath } from "./next-path";
import { effectivePasswordPolicy, passwordRulesFor } from "./password-policy";
import { inAccountScope, sessionAccount } from "./session-tenant";

const t = messages.passwordChange;

/**
 * Sends the session to the MFA step first, back to `here` after it: a token
 * that must take the step, and a session below AAL2 whose account has a
 * verified factor (Auth refuses the change at AAL1 then). Page-level, whatever
 * the middleware did. If Auth cannot say, the page goes on: the action checks
 * again, and Auth refuses the change at the wrong level anyway.
 */
export async function requireMfaStepForPasswordChange(claims: SessionClaims, here: string): Promise<void> {
  if (claims.aal === "aal2") return;
  const supabase = await createClient();
  const { data } = await supabase.auth.mfa.getAuthenticatorAssuranceLevel();
  const next = `?next=${encodeURIComponent(safeNextPath(here))}`;
  if (claims.mfaStep) redirect(`${mfaStepFor(data?.nextLevel)}${next}`);
  if (data?.nextLevel === "aal2" && data.currentLevel !== "aal2") redirect(`/mfa/verify${next}`);
}

/**
 * The rules of the session's tenant's policy over the platform's floor, as one
 * sentence for the new password's hint («Debe tener al menos 12 caracteres, …
 * y …»). Throws when the policy cannot be read: the page shows its error (D45).
 */
export async function passwordRulesHint(claims: SessionClaims): Promise<string> {
  const policy = effectivePasswordPolicy(await sessionPasswordPolicy(claims));
  const texts = passwordRulesFor(policy).map((rule) => (rule === "min_length" ? t.rule.min_length(policy.minLength) : t.rule[rule]));
  return `${t.rulesLead} ${new Intl.ListFormat("es-MX", { type: "conjunction" }).format(texts)}.`;
}

/**
 * D68 (PR 6e-1): when the session's own account holds HR's temporary password,
 * the sentence that says so and when it expires, in the tenant's time zone;
 * otherwise null. A failed read is reported and the page goes on without it:
 * the change itself does not depend on it.
 */
export async function temporaryPasswordNotice(claims: SessionClaims): Promise<string | null> {
  try {
    const account = await sessionAccount(claims);
    if (!account || account.suspended) return null;
    const expiresAt = await inAccountScope(claims, account, async (tx) => {
      const rows = await tx.$queryRaw<{ expires_at: Date | null }[]>`SELECT public.account_temporary_password_notice() AS expires_at`;
      return rows[0]?.expires_at ?? null;
    });
    if (!(expiresAt instanceof Date)) return null;
    const { timeZone } = await getTenantTimeZone(account.tenantId);
    return t.temporaryNotice(formatInstant(expiresAt, timeZone));
  } catch (error) {
    reportError("auth.temporary_password_notice", error, await requestContext());
    return null;
  }
}

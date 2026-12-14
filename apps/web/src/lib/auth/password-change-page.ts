// D68 (Phase 11 PR 6b-2): what the two pages of the change of password share
// («Cambiar contraseña» in «Mi perfil» and the required change). Server only:
// the tenant's policy is read and turned into text here, in the page, and
// never travels in a Server Action's answer.
import "server-only";
import { redirect } from "next/navigation";
import { messages } from "@/lib/i18n/es-MX";
import type { SessionClaims } from "@/lib/supabase/claims";
import { createClient } from "@/lib/supabase/server";
import { sessionPasswordPolicy } from "./login-policy";
import { mfaStepFor } from "./mfa-policy";
import { safeNextPath } from "./next-path";
import { effectivePasswordPolicy, passwordRulesFor } from "./password-policy";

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

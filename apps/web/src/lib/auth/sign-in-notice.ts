// D68 (Phase 11 PR 6e-3, decisions 3 and 7 of 2026-12-16): after HR reset the
// factors of MFA of a person whose account has no address of its own
// (@accounts.invalid), the sign-in that follows says so once, on its first page
// (D70), without a link or a date. The notice is taken here, in the sign-in's
// Server Action, and is seen once it is handed to the browser: taking it clears
// it, whatever its age, and only one under 30 days old is said
// (account_mfa_reset_notice_take, the session's own account only, never a
// suspended tenant's). It reaches people whose role asks no MFA too.
//
// It never keeps anyone from signing in: an error is reported in the server's
// log and the sign-in goes on without the notice. What can fail before the take
// (the session's levels) leaves the notice for the next sign-in; once taken, it
// is the browser's (D70): a tab closed before the first page, or storage the
// browser refuses, loses it.
import "server-only";
import { messages } from "@/lib/i18n/es-MX";
import { reportError } from "@/lib/log/report";
import { requestContext } from "@/lib/log/request-context";
import { getClaims } from "@/lib/supabase/claims";
import { createClient } from "@/lib/supabase/server";
import { signInLanding, type AssuranceLevels } from "./mfa-policy";
import { inAccountScope, sessionAccount } from "./session-tenant";

/** What the sign-in hands the login form: the text, and the pathname of the first page, which says it. */
export interface SignInNotice {
  text: string;
  path: string;
}

/**
 * The notice of an MFA reset for the session that has just signed in, taken
 * once, with the first page it loads; null when there is none or it could not
 * be read (reported). `passwordChange` is the sign-in's own answer: the token
 * may have been renewed with the claim after its claims were read.
 */
export async function takeSignInNotice(passwordChange: boolean): Promise<SignInNotice | null> {
  try {
    const claims = await getClaims();
    if (!claims) return null;
    const account = await sessionAccount(claims);
    if (!account || account.suspended) return null;
    // The levels first, so the notice is said on the page the sign-in really loads. Only the step and the change
    // ask for them (read from the session's cookie, no request to Auth): a sign-in that goes straight to
    // /dashboard needs none. When they cannot be read, the notice is not taken and waits for the next sign-in.
    let levels: AssuranceLevels | null = null;
    if (claims.mfaStep || passwordChange) {
      const supabase = await createClient();
      const { data, error } = await supabase.auth.mfa.getAuthenticatorAssuranceLevel();
      if (error) {
        reportError("auth.mfa_reset_notice_level", error, await requestContext());
        return null;
      }
      levels = data;
    }
    const taken = await inAccountScope(claims, account, async (tx) => {
      const rows = await tx.$queryRaw<{ at: Date | null }[]>`SELECT public.account_mfa_reset_notice_take() AS at`;
      return rows[0]?.at instanceof Date;
    });
    if (!taken) return null;
    return { text: messages.login.mfaResetNotice, path: signInLanding(claims.mfaStep, passwordChange, levels) };
  } catch (error) {
    reportError("auth.mfa_reset_notice", error, await requestContext());
    return null;
  }
}

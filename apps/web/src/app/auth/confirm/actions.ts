"use server";

import { cookies, headers } from "next/headers";
import { z } from "zod";
import { recoveryTenantAllowed } from "@/lib/auth/session-tenant";
import { safeError } from "@/lib/errors/safe-error";
import { messages } from "@/lib/i18n/es-MX";
import { log } from "@/lib/log/logger";
import { reportError } from "@/lib/log/report";
import { requestContext } from "@/lib/log/request-context";
import { clientIp, consumeRateLimit, rateLimitMessage } from "@/lib/rate-limit";
import { createClient } from "@/lib/supabase/server";
import { COMPANY_CODE_COOKIE, requestedTenant } from "@/lib/tenant/host";

// D68 (Phase 11 PR 6d-2, decision 16 as amended): the reset link of the email
// opens /auth/confirm#<token>; the page takes the token out of the address bar
// and sends it here, in the action's body, only when the person presses
// «Continuar» (decision 16's confirm button: a mail scanner that loads the
// page does not spend the link), so it never reaches a server log, a Referer
// or the history. Here, in order: its own limiter per client IP
// (fail closed, D28), zod .strict() (a recovery token hash: 56 hexadecimal
// characters, never a PKCE one), Auth's verification on this request's
// cookies (one use; Auth refuses a used, expired or unknown token), and D21:
// the session's account must belong to the tenant the host or the company
// code names, or the session it just began ends here. Every refusal of the
// link gets the same text; a failure of Auth (thrown, or answered as an
// error with no status, 429 or a 5xx: the link may still work) is
// safeError's with `retry`, and a failed tenant lookup fails closed (refused,
// its session ended, logged with the request id).
// The session that opens has the required change of password (the hook's
// password_reset): the page then loads /password-change in full. `retry` says
// whether the same link may still work (the limiter or Auth failing): the page
// keeps its button only then.

const t = messages.passwordReset;

const RecoveryLink = z.object({ tokenHash: z.string().regex(/^[0-9a-f]{56}$/) }).strict();

export type RecoveryLinkResult = { ok: true } | { ok: false; error: string; retry: boolean };

export async function confirmRecovery(input: unknown): Promise<RecoveryLinkResult> {
  const limited = await consumeRateLimit("password_reset_confirm", [await clientIp()]);
  if (!limited.allowed) return { ok: false, error: rateLimitMessage(limited), retry: true };

  const parsed = RecoveryLink.safeParse(input);
  if (!parsed.success) return { ok: false, error: t.linkInvalid, retry: false };

  const supabase = await createClient();
  let authUid: string;
  try {
    const { data, error } = await supabase.auth.verifyOtp({ type: "recovery", token_hash: parsed.data.tokenHash });
    if (error && (!error.status || error.status === 429 || error.status >= 500)) {
      // Auth unreachable, throttled or failing (supabase-js answers these instead of throwing): not the link's fault.
      return { ok: false, error: await safeError("auth.password_reset_verify", error, t.linkError), retry: true };
    }
    if (error || !data.user) {
      // Used, expired or unknown: Auth's code and status only, never the token.
      log("info", "auth.password_reset_link_refused", { status: error?.status, code: error?.code }, await requestContext());
      return { ok: false, error: t.linkInvalid, retry: false };
    }
    authUid = data.user.id;
  } catch (error) {
    return { ok: false, error: await safeError("auth.password_reset_verify", error, t.linkError), retry: true };
  }

  // From here on a session is open: anything that fails ends it below (fail closed).
  let allowed = false;
  try {
    const requested = requestedTenant((await headers()).get("host"), (await cookies()).get(COMPANY_CODE_COOKIE)?.value);
    allowed = await recoveryTenantAllowed(authUid, requested);
  } catch (error) {
    reportError("auth.password_reset_tenant_lookup", error, await requestContext());
  }
  if (allowed) return { ok: true };

  // Another tenant's link, or one whose account or tenant can no longer go on: the session it began ends here.
  log("warn", "auth.password_reset_link_tenant_refused", {}, await requestContext());
  const signOutError = await supabase.auth
    .signOut({ scope: "local" })
    .then(({ error }) => error, (error: unknown) => error);
  if (signOutError) reportError("auth.password_reset_sign_out", signOutError, await requestContext());
  return { ok: false, error: t.linkInvalid, retry: false };
}

"use server";

import {
  changeOwnPassword,
  PasswordChangeInput,
  PasswordResetInput,
  resetOwnPassword,
  type PasswordChangeResult,
} from "@/lib/auth/password-change";
import { callerTenantId, stepTenantRefused } from "@/lib/auth/session-tenant";
import { messages } from "@/lib/i18n/es-MX";
import { consumeRateLimit, rateLimitMessage } from "@/lib/rate-limit";
import { getClaims } from "@/lib/supabase/claims";

// D68 (Phase 11 PR 6b-2, item 4): the change of the person's own password, the
// one Server Action of «Cambiar contraseña» in «Mi perfil» and of the required
// change. The person's own rule (no can(), no id in the input): the session's
// own account. Here, its session, its own limiter (password_change, fail
// closed) and zod .strict(); changeOwnPassword does the rest, with its
// transaction, its audit entry and safeError(). D68 (PR 6d-2): after a reset
// link, PasswordResetInput and resetOwnPassword instead.
const t = messages.passwordChange;

export async function changePassword(input: unknown): Promise<PasswordChangeResult> {
  const claims = await getClaims();
  if (!claims || (await stepTenantRefused(claims))) return { ok: false, error: t.noSession, signInAgain: true };

  const tenantId = await callerTenantId(claims);
  const limited = await consumeRateLimit("password_change", [tenantId ?? "", claims.userId], tenantId);
  if (!limited.allowed) return { ok: false, error: rateLimitMessage(limited) };

  // D68 (PR 6d-2): a session that began with a reset link sets the new password with no current one.
  if (!claims.mfaStep && claims.passwordChange && claims.passwordReset) {
    const reset = PasswordResetInput.safeParse(input);
    if (!reset.success) return { ok: false, error: t.invalidInput };
    return resetOwnPassword(claims, reset.data);
  }

  const parsed = PasswordChangeInput.safeParse(input);
  if (!parsed.success) return { ok: false, error: t.invalidInput };
  return changeOwnPassword(claims, parsed.data);
}

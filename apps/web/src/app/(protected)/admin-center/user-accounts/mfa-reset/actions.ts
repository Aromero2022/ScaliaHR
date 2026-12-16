"use server";

import { z } from "zod";
import { currentUserOrError } from "@/lib/auth/current-user";
import { resetMfa, type MfaResetDone, type MfaResetScope } from "@/lib/auth/mfa-reset-admin";
import { can } from "@/lib/authz/can";
import { safeError } from "@/lib/errors/safe-error";
import { messages } from "@/lib/i18n/es-MX";
import { limitWrite } from "@/lib/rate-limit";
import { getClaims } from "@/lib/supabase/claims";

// D68 (Phase 11 PR 6e-3): HR removes a person's factors of MFA so they enroll a
// new one. In D64's order, as the temporary password's (6e-1) and the link's
// (6e-2): a token (limitWrite, D28), zod (.strict()), a session of the tenant
// with AAL2, can() for admin.reset_user_access (edit), then
// lib/auth/mfa-reset-admin.ts, which asks the key, AAL2, the tenant and the
// person's population again in the database and removes the factors and the
// sessions with their audit entry in one transaction. No privileged key: this
// file does not import lib/auth/auth-admin.ts (__tests__/static/auth-admin.test.ts).
// When both notices went, the screen loads in full with a notice (fullReload,
// D70); otherwise the dialog says who was not told and stays until «Listo».

const e = messages.mfaReset.errors;

const ResetMfa = z.object({ personId: z.guid() }).strict();

type ActionResult<T> = { success: true; data: T } | { success: false; error: string };

export async function resetMfaAction(input: unknown): Promise<ActionResult<MfaResetDone>> {
  const limited = await limitWrite();
  if (limited) return { success: false, error: limited };
  const parsed = ResetMfa.safeParse(input);
  if (!parsed.success) return { success: false, error: e.invalidInput };
  let scope: MfaResetScope;
  try {
    const claims = await getClaims();
    if (!claims?.tenantId) return { success: false, error: e.noSession };
    if (claims.aal !== "aal2") return { success: false, error: e.needsMfa };
    const { user, error } = await currentUserOrError();
    if (error) return { success: false, error };
    if (!user) return { success: false, error: e.noSession };
    const { allowed } = await can(user.id, "admin.reset_user_access", "edit");
    if (!allowed) return { success: false, error: e.noPermission };
    scope = { userId: claims.userId, tenantId: claims.tenantId, aal: "aal2" };
  } catch (error) {
    return { success: false, error: await safeError("mfa_reset.authorize", error, e.error) };
  }
  return resetMfa(scope, parsed.data.personId);
}

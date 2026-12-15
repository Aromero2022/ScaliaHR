"use server";

import { z } from "zod";
import { setAuthUserPassword } from "@/lib/auth/auth-admin";
import { currentUserOrError } from "@/lib/auth/current-user";
import { setTemporaryPassword, type TemporaryPasswordCreated, type TemporaryPasswordScope } from "@/lib/auth/temporary-password-admin";
import { can } from "@/lib/authz/can";
import { safeError } from "@/lib/errors/safe-error";
import { messages } from "@/lib/i18n/es-MX";
import { limitWrite } from "@/lib/rate-limit";
import { getClaims } from "@/lib/supabase/claims";

// D68 (Phase 11 PR 6e-1, decision 15): HR's temporary password for a person
// with no email of their own. In D64's order: a token (limitWrite, D28), zod
// (.strict()), a session of the tenant with AAL2, can() for
// admin.reset_user_access (edit), then lib/auth/temporary-password-admin.ts,
// which asks the key, AAL2, the tenant and the person's population again in
// the database and writes its audit entry with each step. This file is the
// only importer of lib/auth/auth-admin.ts (the key of Auth's admin API), and it
// exports this one action (__tests__/static/auth-admin.test.ts).
// The password comes back once, in this answer; the screen shows it and loads
// in full when HR is done (fullReload, D70), with a notice that has no password.

const e = messages.temporaryPassword.errors;

const SetTemporaryPassword = z.object({ personId: z.guid() }).strict();

type ActionResult<T> = { success: true; data: T } | { success: false; error: string };

export async function setTemporaryPasswordAction(input: unknown): Promise<ActionResult<TemporaryPasswordCreated>> {
  const limited = await limitWrite();
  if (limited) return { success: false, error: limited };
  const parsed = SetTemporaryPassword.safeParse(input);
  if (!parsed.success) return { success: false, error: e.invalidInput };
  let scope: TemporaryPasswordScope;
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
    return { success: false, error: await safeError("temporary_password.authorize", error, e.error) };
  }
  return setTemporaryPassword(scope, parsed.data.personId, setAuthUserPassword);
}

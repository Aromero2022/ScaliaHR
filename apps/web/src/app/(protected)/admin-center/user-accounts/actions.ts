"use server";

import { z } from "zod";
import { currentUserOrError } from "@/lib/auth/current-user";
import { unlockAccount } from "@/lib/auth/user-accounts-admin";
import { can } from "@/lib/authz/can";
import { safeError } from "@/lib/errors/safe-error";
import { messages } from "@/lib/i18n/es-MX";
import { limitWrite } from "@/lib/rate-limit";
import { getClaims } from "@/lib/supabase/claims";

// D68 (Phase 11 PR 6d-1, item 7b): «Cuentas de usuario». In D64's order: a
// token (limitWrite, D28), zod (.strict()), a session of the tenant with AAL2,
// can() for admin.manage_user_accounts (edit), then
// lib/auth/user-accounts-admin.ts runs unlock_account(), which asks the key,
// AAL2 and the account's tenant again and writes its audit entry in the same
// transaction. An unexpected failure carries the request id (D27). The screen
// loads in full after it (fullReload, D70) with the notice this returns.

const t = messages.userAccounts;
const e = t.errors;

const UnlockAccount = z.object({ userId: z.guid() }).strict();

type ActionResult<T> = { success: true; data: T } | { success: false; error: string };

export async function unlockAccountAction(input: unknown): Promise<ActionResult<{ unlocked: boolean }>> {
  const limited = await limitWrite();
  if (limited) return { success: false, error: limited };
  const parsed = UnlockAccount.safeParse(input);
  if (!parsed.success) return { success: false, error: e.invalidInput };
  let scope: { userId: string; tenantId: string; aal: "aal2" };
  try {
    const claims = await getClaims();
    if (!claims?.tenantId) return { success: false, error: e.noSession };
    if (claims.aal !== "aal2") return { success: false, error: e.needsMfa };
    const { user, error } = await currentUserOrError();
    if (error) return { success: false, error };
    if (!user) return { success: false, error: e.noSession };
    const { allowed } = await can(user.id, "admin.manage_user_accounts", "edit");
    if (!allowed) return { success: false, error: e.noPermission };
    scope = { userId: claims.userId, tenantId: claims.tenantId, aal: "aal2" };
  } catch (error) {
    return { success: false, error: await safeError("user_accounts.unlock.authorize", error, e.unlockError) };
  }
  return unlockAccount(scope, parsed.data.userId);
}

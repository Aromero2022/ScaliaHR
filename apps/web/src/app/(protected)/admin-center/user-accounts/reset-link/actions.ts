"use server";

import { z } from "zod";
import { currentUserOrError } from "@/lib/auth/current-user";
import { requestResetLink, type ResetLinkRequested, type ResetLinkScope } from "@/lib/auth/reset-link-admin";
import { can } from "@/lib/authz/can";
import { safeError } from "@/lib/errors/safe-error";
import { messages } from "@/lib/i18n/es-MX";
import { limitWrite } from "@/lib/rate-limit";
import { getClaims } from "@/lib/supabase/claims";

// D68 (Phase 11 PR 6e-2, decisions 14 and 15): HR's one-time link for a
// person with an address of their own. In D64's order, as the temporary
// password's (6e-1): a token (limitWrite, D28), zod (.strict()), a session of
// the tenant with AAL2, can() for admin.reset_user_access (edit), then
// lib/auth/reset-link-admin.ts, which asks the key, AAL2, the tenant and the
// person's population again in the database and writes the request with its
// audit entry in one transaction. No privileged key: this file does not import
// lib/auth/auth-admin.ts (__tests__/static/auth-admin.test.ts).
// The answer is that the link was asked for, never the link: the worker sends
// it, and the page shows each request's status. The screen loads in full with
// a notice (fullReload, D70).

const e = messages.resetLink.errors;

const RequestResetLink = z.object({ personId: z.guid() }).strict();

type ActionResult<T> = { success: true; data: T } | { success: false; error: string };

export async function requestResetLinkAction(input: unknown): Promise<ActionResult<ResetLinkRequested>> {
  const limited = await limitWrite();
  if (limited) return { success: false, error: limited };
  const parsed = RequestResetLink.safeParse(input);
  if (!parsed.success) return { success: false, error: e.invalidInput };
  let scope: ResetLinkScope;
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
    return { success: false, error: await safeError("reset_link.authorize", error, e.error) };
  }
  return requestResetLink(scope, parsed.data.personId);
}

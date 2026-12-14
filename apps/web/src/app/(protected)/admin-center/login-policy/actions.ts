"use server";

import { currentUserOrError } from "@/lib/auth/current-user";
import {
  loginPolicyInputError,
  ReadLoginPolicyCount,
  RequestPasswordChangeAll,
  UpdateLoginPolicy,
} from "@/lib/auth/login-policy-settings";
import {
  readLoginPolicyCount,
  requestPasswordChangeAll,
  updateLoginPolicy,
  type LoginPolicyScope,
} from "@/lib/auth/login-policy-admin";
import { can } from "@/lib/authz/can";
import { safeError } from "@/lib/errors/safe-error";
import { messages } from "@/lib/i18n/es-MX";
import { limitRead, limitWrite } from "@/lib/rate-limit";
import { getClaims } from "@/lib/supabase/claims";

// D68 (Phase 11 PR 6b-3): «Contraseña e inicio de sesión». In D64's order: a
// token (limitWrite for the writes, limitRead for the counts, D28), zod
// (.strict()), a session of the tenant with AAL2, can() for
// admin.manage_login_policy (edit), then lib/auth/login-policy-admin.ts runs
// the write and its audit entry in one transaction (RLS and the functions ask
// the same key and AAL2 again). An unexpected failure carries the request id
// (D27), a refusal its own text. No action revalidates: the screen loads in
// full after a write (fullReload, D70).

const t = messages.loginPolicy;
const e = t.errors;

type ActionResult<T> = { success: true; data: T } | { success: false; error: string };

/** The session's scope when it may change the policy, or the text that says why not. */
async function authorize(event: string, fallback: string): Promise<{ ok: LoginPolicyScope; error?: never } | { ok?: never; error: string }> {
  try {
    const claims = await getClaims();
    if (!claims?.tenantId) return { error: e.noSession };
    if (claims.aal !== "aal2") return { error: e.needsMfa };
    const { user, error } = await currentUserOrError();
    if (error) return { error };
    if (!user) return { error: e.noSession };
    const { allowed } = await can(user.id, "admin.manage_login_policy", "edit");
    if (!allowed) return { error: e.noPermission };
    // AAL2 was read from the claims above: the scope carries it to RLS and the functions (requesting_aal2()).
    return { ok: { userId: claims.userId, tenantId: claims.tenantId, aal: "aal2" } };
  } catch (error) {
    return { error: await safeError(`${event}.authorize`, error, fallback) };
  }
}

export async function updateLoginPolicyAction(input: unknown): Promise<ActionResult<{ changed: boolean; message: string }>> {
  const limited = await limitWrite();
  if (limited) return { success: false, error: limited };
  const parsed = UpdateLoginPolicy.safeParse(input);
  if (!parsed.success) return { success: false, error: loginPolicyInputError(parsed.error) };
  const auth = await authorize("login_policy.update", e.saveError);
  if (auth.error !== undefined) return { success: false, error: auth.error };
  const written = await updateLoginPolicy(auth.ok, parsed.data);
  if (!written.success) return written;
  const { changed } = written.data;
  return { success: true, data: { changed, message: changed ? t.saved : t.unchanged } };
}

export async function requestPasswordChangeAllAction(input: unknown): Promise<ActionResult<{ marked: number; message: string }>> {
  const limited = await limitWrite();
  if (limited) return { success: false, error: limited };
  if (!RequestPasswordChangeAll.safeParse(input).success) return { success: false, error: e.invalidInput };
  const auth = await authorize("login_policy.request_change_all", e.requestError);
  if (auth.error !== undefined) return { success: false, error: auth.error };
  const written = await requestPasswordChangeAll(auth.ok);
  if (!written.success) return written;
  return { success: true, data: { marked: written.data.marked, message: t.requestAll.done(written.data.marked) } };
}

export async function readLoginPolicyCountAction(input: unknown): Promise<ActionResult<{ count: number }>> {
  const limited = await limitRead();
  if (limited) return { success: false, error: limited };
  const parsed = ReadLoginPolicyCount.safeParse(input);
  if (!parsed.success) return { success: false, error: e.invalidInput };
  const auth = await authorize("login_policy.count", e.countError);
  if (auth.error !== undefined) return { success: false, error: auth.error };
  return readLoginPolicyCount(auth.ok, parsed.data.count);
}

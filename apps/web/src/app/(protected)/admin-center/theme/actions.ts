"use server";

import { revalidateTag } from "next/cache";
import { currentUserOrError } from "@/lib/auth/current-user";
import { can } from "@/lib/authz/can";
import { safeError } from "@/lib/errors/safe-error";
import { messages } from "@/lib/i18n/es-MX";
import { limitWrite } from "@/lib/rate-limit";
import { getClaims } from "@/lib/supabase/claims";
import { tenantThemeTag } from "@/lib/theme/theme-tag";
import { discardThemeDraft, publishTheme, resetTheme, restoreThemeVersion, saveThemeDraft, type ThemeScope } from "@/lib/theme/theme-admin";
import { ResetTheme, RestoreThemeVersion, SaveThemeDraft, ThemeDraftRef, type ThemeActionResult } from "@/lib/theme/theme-input";

// D18 (Phase 11, PR 7c): «Tema». In D64's order: a write token (D28), zod
// (.strict(): a preset of PRESET_IDS, ids and the updated_at the screen read),
// a session of the tenant with AAL2, can() for admin.manage_theme (edit), then
// lib/theme/theme-admin.ts writes in one transaction with its THEME_UPDATED
// entry (RLS asks the same key and AAL2 again; publishing, restoring and going
// back to Clean check both themselves). An unexpected failure carries the
// request id (D27), a refusal its own text.
//
// A change to the published theme (publish, restore, back to Clean)
// revalidates the tenant's cached theme (getTenantTheme) in this process once
// the transaction committed; another web process (D36) shows the old one for
// at most 60 s (TENANT_THEME_BOUND_MS). That revalidation renders the page
// again in this action's response (D59, PR 7), so the screen does not keep
// it: every saved change loads the page in full (fullReload, D70), and the
// draft's save, which no page shows outside this one, revalidates nothing;
// neither does discarding the draft (PR 7d), for the same reason.
//
// PR 7d: the page hands these actions to the editor as props, so the client
// module imports nothing of this file (theme-input.ts, ThemeActionResult).

const t = messages.themeManager;
const e = t.errors;

/** The session's scope when it may change the theme, or the text that says why not. */
async function authorize(): Promise<{ ok: ThemeScope; error?: never } | { ok?: never; error: string }> {
  try {
    const claims = await getClaims();
    if (!claims?.tenantId) return { error: e.noSession };
    if (claims.aal !== "aal2") return { error: e.needsMfa };
    const { user, error } = await currentUserOrError();
    if (error) return { error };
    if (!user) return { error: e.noSession };
    const { allowed } = await can(user.id, "admin.manage_theme", "edit");
    if (!allowed) return { error: e.noPermission };
    // AAL2 was read from the claims above: the scope carries it to RLS (requesting_aal2()).
    return { ok: { userId: claims.userId, tenantId: claims.tenantId, aal: "aal2" } };
  } catch (error) {
    return { error: await safeError("theme.authorize", error, e.saveError) };
  }
}

/** After a committed change to the published theme: this process reads it again; a failure is logged, never said. */
async function revalidateTheme(tenantId: string): Promise<void> {
  try {
    revalidateTag(tenantThemeTag(tenantId));
  } catch (error) {
    // The change is committed: the cache expires on its own (TENANT_THEME_REVALIDATE_SECONDS). Logged with the request id.
    await safeError("theme.revalidate", error, e.saveError);
  }
}

export async function saveThemeDraftAction(input: unknown): Promise<ThemeActionResult> {
  // limitWrite, zod and authorize, in that order (D28, D31).
  const limited = await limitWrite();
  if (limited) return { success: false, error: limited };
  const parsed = SaveThemeDraft.safeParse(input);
  if (!parsed.success) return { success: false, error: e.invalidInput };
  const auth = await authorize();
  if (auth.error !== undefined) return { success: false, error: auth.error };
  const written = await saveThemeDraft(auth.ok, parsed.data);
  if (!written.success) return written;
  const { version, created, changed } = written.data;
  return { success: true, data: { message: created ? t.created(version) : changed ? t.saved : t.unchanged } };
}

export async function discardThemeDraftAction(input: unknown): Promise<ThemeActionResult> {
  // limitWrite, zod and authorize, in that order (D28, D31).
  const limited = await limitWrite();
  if (limited) return { success: false, error: limited };
  const parsed = ThemeDraftRef.safeParse(input);
  if (!parsed.success) return { success: false, error: e.invalidInput };
  const auth = await authorize();
  if (auth.error !== undefined) return { success: false, error: auth.error };
  const written = await discardThemeDraft(auth.ok, parsed.data);
  if (!written.success) return written;
  return { success: true, data: { message: t.discarded(written.data.version) } };
}

export async function publishThemeAction(input: unknown): Promise<ThemeActionResult> {
  // limitWrite, zod and authorize, in that order (D28, D31).
  const limited = await limitWrite();
  if (limited) return { success: false, error: limited };
  const parsed = ThemeDraftRef.safeParse(input);
  if (!parsed.success) return { success: false, error: e.invalidInput };
  const auth = await authorize();
  if (auth.error !== undefined) return { success: false, error: auth.error };
  const written = await publishTheme(auth.ok, parsed.data);
  if (!written.success) return written;
  await revalidateTheme(auth.ok.tenantId);
  return { success: true, data: { message: t.published(written.data.version) } };
}

export async function restoreThemeVersionAction(input: unknown): Promise<ThemeActionResult> {
  // limitWrite, zod and authorize, in that order (D28, D31).
  const limited = await limitWrite();
  if (limited) return { success: false, error: limited };
  const parsed = RestoreThemeVersion.safeParse(input);
  if (!parsed.success) return { success: false, error: e.invalidInput };
  const auth = await authorize();
  if (auth.error !== undefined) return { success: false, error: auth.error };
  const written = await restoreThemeVersion(auth.ok, parsed.data);
  if (!written.success) return written;
  await revalidateTheme(auth.ok.tenantId);
  return { success: true, data: { message: t.restored(written.data.version) } };
}

export async function resetThemeAction(input: unknown): Promise<ThemeActionResult> {
  // limitWrite, zod and authorize, in that order (D28, D31).
  const limited = await limitWrite();
  if (limited) return { success: false, error: limited };
  const parsed = ResetTheme.safeParse(input);
  if (!parsed.success) return { success: false, error: e.invalidInput };
  const auth = await authorize();
  if (auth.error !== undefined) return { success: false, error: auth.error };
  const written = await resetTheme(auth.ok, parsed.data);
  if (!written.success) return written;
  await revalidateTheme(auth.ok.tenantId);
  return { success: true, data: { message: t.resetDone(written.data.version) } };
}

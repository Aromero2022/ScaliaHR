"use server";

import { currentUserOrError } from "@/lib/auth/current-user";
import { can } from "@/lib/authz/can";
import { safeError } from "@/lib/errors/safe-error";
import { messages } from "@/lib/i18n/es-MX";
import { limitWrite } from "@/lib/rate-limit";
import { getClaims } from "@/lib/supabase/claims";
import { SetModule, moduleInputError, setModule, type ModuleResult } from "@/lib/tenant/modules-admin";
import { loadModulesView, type ModuleView } from "@/lib/tenant/modules-view";
import type { SessionScope } from "@/lib/workflows/engine";

// D64 (Phase 11, PR 3b): «Módulos activos». In D64's order: a write token
// (D28), zod (D31), a session of the tenant with AAL2, can() for
// admin.manage_modules (edit), then lib/tenant/modules-admin.ts takes the
// per-tenant lock and writes the switch and its audit entry in one
// transaction; an unexpected failure carries the request id (D27), a refusal
// (session, AAL2, permission, input) its own text.
//
// No action revalidates a path (rule of PR 103, D59): the switch returns the
// modules as saved (`modules`) and the page shows that.

const t = messages.modulesPage.errors;

export type ModuleActionResult = ModuleResult<{ changed: boolean; modules: ModuleView[] | null }>;

/** The session's scope when it may switch modules, or the text that says why not. */
async function authorize(): Promise<{ ok: SessionScope; error?: never } | { ok?: never; error: string }> {
  const claims = await getClaims();
  if (!claims?.tenantId) return { error: t.noSession };
  if (claims.aal !== "aal2") return { error: t.needsMfa };
  const { user, error } = await currentUserOrError();
  if (error) return { error };
  if (!user) return { error: t.noSession };
  let allowed: boolean;
  try {
    ({ allowed } = await can(user.id, "admin.manage_modules", "edit"));
  } catch (error) {
    return { error: await safeError("modules.authorize", error, t.saveError) };
  }
  if (!allowed) return { error: t.noPermission };
  return { ok: { userId: claims.userId, tenantId: claims.tenantId } };
}

/** The modules as saved, or null when they cannot be read (the switch is committed by then; the miss is logged). */
async function savedModules(): Promise<ModuleView[] | null> {
  try {
    const read = await loadModulesView();
    return read.error ? null : read.modules;
  } catch (error) {
    await safeError("modules.saved_view", error, t.viewStale);
    return null;
  }
}

export async function setModuleAction(input: unknown): Promise<ModuleActionResult> {
  const limited = await limitWrite();
  if (limited) return { success: false, error: limited };
  const parsed = SetModule.safeParse(input);
  if (!parsed.success) return { success: false, error: moduleInputError(parsed.error) };
  let auth: Awaited<ReturnType<typeof authorize>>;
  try {
    auth = await authorize();
  } catch (error) {
    return { success: false, error: await safeError("modules.authorize", error, t.saveError) };
  }
  if (auth.error !== undefined) return { success: false, error: auth.error };
  const written = await setModule(auth.ok, parsed.data);
  if (!written.success) return written;
  return { success: true, data: { changed: written.data.changed, modules: await savedModules() } };
}

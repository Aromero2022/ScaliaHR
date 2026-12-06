"use server";

import { currentUserOrError } from "@/lib/auth/current-user";
import { can } from "@/lib/authz/can";
import { safeError } from "@/lib/errors/safe-error";
import { messages } from "@/lib/i18n/es-MX";
import { limitWrite } from "@/lib/rate-limit";
import {
  CopyRole,
  CreateRole,
  DeactivateRole,
  UpdateRole,
  copyRole,
  createRole,
  deactivateRole,
  inputError,
  updateRole,
  type RoleResult,
} from "@/lib/rbp/roles";
import { loadRolesView, type RolesView } from "@/lib/rbp/view";
import { getClaims } from "@/lib/supabase/claims";
import type { SessionScope } from "@/lib/workflows/engine";

// D63 (Phase 11, PR 2a): «Gestionar roles», the real CRUD that replaces D43's
// simulation. In D63's order: a write token (D28), zod against the catalog
// (D31), a session of the tenant with AAL2, can() for admin.manage_roles
// (edit), then lib/rbp/roles.ts takes the per-tenant lock and writes, with
// its audit entries, in one transaction; failures carry the request id (D27).
//
// No action revalidates a path (rule of PR 103, D59): each one returns the
// roles as saved (`view`) and the editor shows that. The page is dynamic, so
// it is read fresh the next time someone opens it.

const t = messages.roles.errors;

export type RoleActionResult = RoleResult<{ roleId: string; view: RolesView | null }>;

interface Authorized {
  scope: SessionScope;
  /** users.id, to read what the writer holds. */
  userId: string;
}

/** The session's scope when it may manage roles, or the text that says why not. */
async function authorize(): Promise<{ ok: Authorized; error?: never } | { ok?: never; error: string }> {
  const claims = await getClaims();
  if (!claims?.tenantId) return { error: t.noSession };
  if (claims.aal !== "aal2") return { error: t.needsMfa };
  // D45: a failed read of the employee row returns its safe error, not "no session".
  const { user, error } = await currentUserOrError();
  if (error) return { error };
  if (!user) return { error: t.noSession };
  let allowed: boolean;
  try {
    ({ allowed } = await can(user.id, "admin.manage_roles", "edit"));
  } catch (error) {
    return { error: await safeError("manage_roles.authorize", error, t.saveError) };
  }
  if (!allowed) return { error: t.noPermission };
  return { ok: { scope: { userId: claims.userId, tenantId: claims.tenantId }, userId: user.id } };
}

/**
 * The roles as saved, or null when they cannot be read: the write is committed
 * by then, so this never throws, and the miss is logged with the request id
 * (the editor then says the change is saved and to reload).
 */
async function savedView(userId: string): Promise<RolesView | null> {
  try {
    const read = await loadRolesView(userId);
    return read.rolesError || read.groupsError ? null : read.view;
  } catch (error) {
    await safeError("manage_roles.saved_view", error, t.viewStale);
    return null;
  }
}

async function finish(written: RoleResult<{ roleId: string }>, userId: string): Promise<RoleActionResult> {
  if (!written.success) return written;
  return { success: true, data: { roleId: written.data.roleId, view: await savedView(userId) } };
}

export async function createRoleAction(input: unknown): Promise<RoleActionResult> {
  const limited = await limitWrite();
  if (limited) return { success: false, error: limited };
  const parsed = CreateRole.safeParse(input);
  if (!parsed.success) return { success: false, error: inputError(parsed.error) };
  const auth = await authorize();
  if (auth.error !== undefined) return { success: false, error: auth.error };
  return finish(await createRole(auth.ok.scope, parsed.data), auth.ok.userId);
}

export async function updateRoleAction(input: unknown): Promise<RoleActionResult> {
  const limited = await limitWrite();
  if (limited) return { success: false, error: limited };
  const parsed = UpdateRole.safeParse(input);
  if (!parsed.success) return { success: false, error: inputError(parsed.error) };
  const auth = await authorize();
  if (auth.error !== undefined) return { success: false, error: auth.error };
  return finish(await updateRole(auth.ok.scope, parsed.data), auth.ok.userId);
}

export async function copyRoleAction(input: unknown): Promise<RoleActionResult> {
  const limited = await limitWrite();
  if (limited) return { success: false, error: limited };
  const parsed = CopyRole.safeParse(input);
  if (!parsed.success) return { success: false, error: inputError(parsed.error) };
  const auth = await authorize();
  if (auth.error !== undefined) return { success: false, error: auth.error };
  return finish(await copyRole(auth.ok.scope, parsed.data), auth.ok.userId);
}

export async function deactivateRoleAction(input: unknown): Promise<RoleActionResult> {
  const limited = await limitWrite();
  if (limited) return { success: false, error: limited };
  const parsed = DeactivateRole.safeParse(input);
  if (!parsed.success) return { success: false, error: inputError(parsed.error) };
  const auth = await authorize();
  if (auth.error !== undefined) return { success: false, error: auth.error };
  return finish(await deactivateRole(auth.ok.scope, parsed.data), auth.ok.userId);
}

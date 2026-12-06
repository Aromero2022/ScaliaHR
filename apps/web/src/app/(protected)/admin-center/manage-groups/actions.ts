"use server";

import { currentUserOrError } from "@/lib/auth/current-user";
import { can } from "@/lib/authz/can";
import { safeError } from "@/lib/errors/safe-error";
import { messages } from "@/lib/i18n/es-MX";
import { limitWrite } from "@/lib/rate-limit";
import {
  CopyGroup,
  CreateGroup,
  DeactivateGroup,
  PreviewGroup,
  UpdateGroup,
  copyGroup,
  createGroup,
  deactivateGroup,
  groupInputError,
  previewGroup,
  updateGroup,
  type GroupResult,
} from "@/lib/rbp/groups";
import { loadGroupsView, type GroupsView } from "@/lib/rbp/groups-view";
import { getClaims } from "@/lib/supabase/claims";
import type { SessionScope } from "@/lib/workflows/engine";

// D63 (Phase 11, PR 2b): «Gestionar grupos». In D63's order: a write token
// (D28), zod (D31), a session of the tenant with AAL2, can() for
// admin.manage_permission_groups (edit), then lib/rbp/groups.ts takes the
// per-tenant lock and writes, with its audit entries, in one transaction;
// failures carry the request id (D27). The member preview counts as a write
// for the rate limiter: each one asks the database to evaluate criteria.
//
// No action revalidates a path (rule of PR 103, D59): each write returns the
// groups as saved (`view`) and the manager shows that.

const t = messages.groups.errors;

export type GroupActionResult = GroupResult<{ groupId: string; view: GroupsView | null }>;

/** The session's scope when it may manage groups, or the text that says why not. */
async function authorize(): Promise<{ ok: SessionScope; error?: never } | { ok?: never; error: string }> {
  const claims = await getClaims();
  if (!claims?.tenantId) return { error: t.noSession };
  if (claims.aal !== "aal2") return { error: t.needsMfa };
  const { user, error } = await currentUserOrError();
  if (error) return { error };
  if (!user) return { error: t.noSession };
  let allowed: boolean;
  try {
    ({ allowed } = await can(user.id, "admin.manage_permission_groups", "edit"));
  } catch (error) {
    return { error: await safeError("manage_groups.authorize", error, t.saveError) };
  }
  if (!allowed) return { error: t.noPermission };
  return { ok: { userId: claims.userId, tenantId: claims.tenantId } };
}

/** The groups as saved, or null when they cannot be read (the write is committed by then; the miss is logged). */
async function savedView(): Promise<GroupsView | null> {
  try {
    const read = await loadGroupsView();
    return read.groupsError || read.optionsError ? null : read.view;
  } catch (error) {
    await safeError("manage_groups.saved_view", error, t.viewStale);
    return null;
  }
}

async function finish(written: GroupResult<{ groupId: string }>): Promise<GroupActionResult> {
  if (!written.success) return written;
  return { success: true, data: { groupId: written.data.groupId, view: await savedView() } };
}

export async function createGroupAction(input: unknown): Promise<GroupActionResult> {
  const limited = await limitWrite();
  if (limited) return { success: false, error: limited };
  const parsed = CreateGroup.safeParse(input);
  if (!parsed.success) return { success: false, error: groupInputError(parsed.error) };
  const auth = await authorize();
  if (auth.error !== undefined) return { success: false, error: auth.error };
  return finish(await createGroup(auth.ok, parsed.data));
}

export async function updateGroupAction(input: unknown): Promise<GroupActionResult> {
  const limited = await limitWrite();
  if (limited) return { success: false, error: limited };
  const parsed = UpdateGroup.safeParse(input);
  if (!parsed.success) return { success: false, error: groupInputError(parsed.error) };
  const auth = await authorize();
  if (auth.error !== undefined) return { success: false, error: auth.error };
  return finish(await updateGroup(auth.ok, parsed.data));
}

export async function copyGroupAction(input: unknown): Promise<GroupActionResult> {
  const limited = await limitWrite();
  if (limited) return { success: false, error: limited };
  const parsed = CopyGroup.safeParse(input);
  if (!parsed.success) return { success: false, error: groupInputError(parsed.error) };
  const auth = await authorize();
  if (auth.error !== undefined) return { success: false, error: auth.error };
  return finish(await copyGroup(auth.ok, parsed.data));
}

export async function deactivateGroupAction(input: unknown): Promise<GroupActionResult> {
  const limited = await limitWrite();
  if (limited) return { success: false, error: limited };
  const parsed = DeactivateGroup.safeParse(input);
  if (!parsed.success) return { success: false, error: groupInputError(parsed.error) };
  const auth = await authorize();
  if (auth.error !== undefined) return { success: false, error: auth.error };
  return finish(await deactivateGroup(auth.ok, parsed.data));
}

/** How many people the criteria match: a number from 5 up, or null for «menos de 5». */
export async function previewGroupAction(input: unknown): Promise<GroupResult<{ count: number | null }>> {
  const limited = await limitWrite();
  if (limited) return { success: false, error: limited };
  const parsed = PreviewGroup.safeParse(input);
  if (!parsed.success) return { success: false, error: groupInputError(parsed.error) };
  const auth = await authorize();
  if (auth.error !== undefined) return { success: false, error: auth.error };
  return previewGroup(auth.ok, parsed.data.criteria);
}

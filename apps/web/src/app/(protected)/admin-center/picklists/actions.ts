"use server";

import { currentUserOrError } from "@/lib/auth/current-user";
import { can } from "@/lib/authz/can";
import { safeError } from "@/lib/errors/safe-error";
import { messages } from "@/lib/i18n/es-MX";
import { limitWrite } from "@/lib/rate-limit";
import { getClaims } from "@/lib/supabase/claims";
import {
  createPicklist,
  createValue,
  setValueStatus,
  updatePicklist,
  updateValue,
  type PicklistResult,
  type PicklistScope,
} from "@/lib/picklists/admin";
import { loadPicklistDetail } from "@/lib/picklists/admin-view";
import { z } from "zod";
import {
  CreatePicklist,
  CreateValue,
  SetValueStatus,
  UpdatePicklist,
  UpdateValue,
  picklistInputError,
  type PicklistField,
  type PicklistRow,
} from "@/lib/picklists/model";

// D65 (Phase 11, PR 4a): the Picklist Center. In D64's order: a write token
// (D28), zod (D31), a session of the tenant with AAL2, can() for
// admin.manage_picklists (edit), then lib/picklists/admin.ts takes the
// per-tenant lock and writes the rows and their audit entry in one
// transaction (RLS asks the same key and AAL2 again); an unexpected failure
// carries the request id (D27), a refusal its own text.
//
// No action revalidates a path (rule of PR 103, D59): a write returns the
// picklist as saved (`detail`, null when it could not be read again) and the
// page shows that; a new picklist returns its code and the page navigates.
// The picklist read again is the one the write touched (its code comes from
// the database), never one the browser names.

const t = messages.picklistsPage.errors;

type Detail = { picklist: PicklistRow; parent: PicklistRow | null } | null;
export type PicklistActionResult = PicklistResult<{ changed: boolean; detail: Detail }>;

/** The session's scope when it may edit picklists, or the text that says why not. */
async function authorize(): Promise<{ ok: PicklistScope; error?: never } | { ok?: never; error: string }> {
  const claims = await getClaims();
  if (!claims?.tenantId) return { error: t.noSession };
  if (claims.aal !== "aal2") return { error: t.needsMfa };
  const { user, error } = await currentUserOrError();
  if (error) return { error };
  if (!user) return { error: t.noSession };
  const { allowed } = await can(user.id, "admin.manage_picklists", "edit");
  if (!allowed) return { error: t.noPermission };
  // AAL2 was read from the claims above: the scope carries it to RLS (requesting_aal2()).
  return { ok: { userId: claims.userId, tenantId: claims.tenantId, aal: "aal2" } };
}

/** authorize(), with an unexpected failure logged and answered as a failed save. */
async function authorizeSafely(): Promise<{ ok: PicklistScope; error?: never } | { ok?: never; error: string }> {
  try {
    return await authorize();
  } catch (error) {
    return { error: await safeError("picklists.authorize", error, t.saveError) };
  }
}

/** The picklist the write touched, as saved, or null when it cannot be read (the write is committed by then; the miss is logged). */
async function saved(code: string): Promise<Detail> {
  try {
    const read = await loadPicklistDetail(code);
    if (read.error) return null; // loadPicklistDetail logged it with the request id
    if (!read.picklist) {
      await safeError("picklists.saved_view", new Error(`picklist ${code} not readable after its write`), t.viewStale);
      return null;
    }
    return { picklist: read.picklist, parent: read.parent };
  } catch (error) {
    await safeError("picklists.saved_view", error, t.viewStale);
    return null;
  }
}

export async function createPicklistAction(input: unknown): Promise<PicklistResult<{ code: string }>> {
  // limitWrite, zod and authorize, in that order (D28, D31).
  const limited = await limitWrite();
  if (limited) return { success: false, error: limited };
  const parsed = CreatePicklist.safeParse(input);
  if (!parsed.success) return { success: false, ...picklistInputError(parsed.error) };
  const auth = await authorizeSafely();
  if (auth.error !== undefined) return { success: false, error: auth.error };
  const written = await createPicklist(auth.ok, parsed.data);
  return written.success ? { success: true, data: { code: written.data.code } } : written;
}

export async function updatePicklistAction(input: unknown): Promise<PicklistActionResult> {
  // limitWrite, zod and authorize, in that order (D28, D31).
  const limited = await limitWrite();
  if (limited) return { success: false, error: limited };
  const parsed = UpdatePicklist.safeParse(input);
  if (!parsed.success) return { success: false, ...picklistInputError(parsed.error) };
  const auth = await authorizeSafely();
  if (auth.error !== undefined) return { success: false, error: auth.error };
  const written = await updatePicklist(auth.ok, parsed.data);
  if (!written.success) return written;
  return { success: true, data: { changed: written.data.changed, detail: await saved(written.data.code) } };
}

export async function createValueAction(input: unknown): Promise<PicklistActionResult> {
  // limitWrite, zod and authorize, in that order (D28, D31).
  const limited = await limitWrite();
  if (limited) return { success: false, error: limited };
  const parsed = CreateValue.safeParse(input);
  if (!parsed.success) return { success: false, ...picklistInputError(parsed.error) };
  const auth = await authorizeSafely();
  if (auth.error !== undefined) return { success: false, error: auth.error };
  const written = await createValue(auth.ok, parsed.data);
  if (!written.success) return written;
  return { success: true, data: { changed: true, detail: await saved(written.data.code) } };
}

export async function updateValueAction(input: unknown): Promise<PicklistActionResult> {
  // limitWrite, zod and authorize, in that order (D28, D31).
  const limited = await limitWrite();
  if (limited) return { success: false, error: limited };
  const parsed = UpdateValue.safeParse(input);
  if (!parsed.success) return { success: false, ...picklistInputError(parsed.error) };
  const auth = await authorizeSafely();
  if (auth.error !== undefined) return { success: false, error: auth.error };
  const written = await updateValue(auth.ok, parsed.data);
  if (!written.success) return written;
  return { success: true, data: { changed: written.data.changed, detail: await saved(written.data.code) } };
}

export async function setValueStatusAction(input: unknown): Promise<PicklistActionResult> {
  // limitWrite, zod and authorize, in that order (D28, D31).
  const limited = await limitWrite();
  if (limited) return { success: false, error: limited };
  const parsed = SetValueStatus.safeParse(input);
  if (!parsed.success) return { success: false, ...picklistInputError(parsed.error) };
  const auth = await authorizeSafely();
  if (auth.error !== undefined) return { success: false, error: auth.error };
  const written = await setValueStatus(auth.ok, parsed.data);
  if (!written.success) return written;
  return { success: true, data: { changed: written.data.changed, detail: await saved(written.data.code) } };
}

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
} from "@/lib/picklists/admin";
import { loadPicklistDetail } from "@/lib/picklists/admin-view";
import { z } from "zod";
import {
  CreatePicklist,
  CreateValue,
  PICKLIST_CODE,
  SetValueStatus,
  UpdatePicklist,
  UpdateValue,
  picklistInputError,
  type PicklistRow,
} from "@/lib/picklists/model";
import type { SessionScope } from "@/lib/workflows/engine";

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

const t = messages.picklistsPage.errors;

/** The code of the picklist the page shows, to read it again after a write (zod: it comes from the browser). */
const PicklistCode = z.string().regex(PICKLIST_CODE);

type Detail = { picklist: PicklistRow; parent: PicklistRow | null } | null;
export type PicklistActionResult = PicklistResult<{ changed: boolean; detail: Detail }>;

/** The session's scope when it may edit picklists, or the text that says why not. */
async function authorize(): Promise<{ ok: SessionScope; error?: never } | { ok?: never; error: string }> {
  const claims = await getClaims();
  if (!claims?.tenantId) return { error: t.noSession };
  if (claims.aal !== "aal2") return { error: t.needsMfa };
  const { user, error } = await currentUserOrError();
  if (error) return { error };
  if (!user) return { error: t.noSession };
  const { allowed } = await can(user.id, "admin.manage_picklists", "edit");
  if (!allowed) return { error: t.noPermission };
  return { ok: { userId: claims.userId, tenantId: claims.tenantId } };
}

/** limitWrite, zod and authorize, in that order; the parsed input and the scope, or the refusal. */
async function prepare<T>(schema: z.ZodType<T, unknown>, input: unknown): Promise<{ ok: { scope: SessionScope; data: T } } | { error: string }> {
  const limited = await limitWrite();
  if (limited) return { error: limited };
  const parsed = schema.safeParse(input);
  if (!parsed.success) return { error: picklistInputError(parsed.error) };
  try {
    const auth = await authorize();
    if (auth.error !== undefined) return { error: auth.error };
    return { ok: { scope: auth.ok, data: parsed.data } };
  } catch (error) {
    return { error: await safeError("picklists.authorize", error, t.saveError) };
  }
}

/** The picklist as saved, or null when it cannot be read (the write is committed by then; the miss is logged). */
async function saved(code: unknown): Promise<Detail> {
  const parsedCode = PicklistCode.safeParse(code);
  if (!parsedCode.success) return null;
  try {
    const read = await loadPicklistDetail(parsedCode.data);
    return read.error || !read.picklist ? null : { picklist: read.picklist, parent: read.parent };
  } catch (error) {
    await safeError("picklists.saved_view", error, t.viewStale);
    return null;
  }
}

export async function createPicklistAction(input: unknown): Promise<PicklistResult<{ code: string }>> {
  const prepared = await prepare(CreatePicklist, input);
  if ("error" in prepared) return { success: false, error: prepared.error };
  const written = await createPicklist(prepared.ok.scope, prepared.ok.data);
  return written.success ? { success: true, data: { code: written.data.code } } : written;
}

export async function updatePicklistAction(input: unknown, code: unknown): Promise<PicklistActionResult> {
  const prepared = await prepare(UpdatePicklist, input);
  if ("error" in prepared) return { success: false, error: prepared.error };
  const written = await updatePicklist(prepared.ok.scope, prepared.ok.data);
  if (!written.success) return written;
  return { success: true, data: { changed: written.data.changed, detail: await saved(written.data.code) } };
}

export async function createValueAction(input: unknown, code: unknown): Promise<PicklistActionResult> {
  const prepared = await prepare(CreateValue, input);
  if ("error" in prepared) return { success: false, error: prepared.error };
  const written = await createValue(prepared.ok.scope, prepared.ok.data);
  if (!written.success) return written;
  return { success: true, data: { changed: true, detail: await saved(code) } };
}

export async function updateValueAction(input: unknown, code: unknown): Promise<PicklistActionResult> {
  const prepared = await prepare(UpdateValue, input);
  if ("error" in prepared) return { success: false, error: prepared.error };
  const written = await updateValue(prepared.ok.scope, prepared.ok.data);
  if (!written.success) return written;
  return { success: true, data: { changed: written.data.changed, detail: await saved(code) } };
}

export async function setValueStatusAction(input: unknown, code: unknown): Promise<PicklistActionResult> {
  const prepared = await prepare(SetValueStatus, input);
  if ("error" in prepared) return { success: false, error: prepared.error };
  const written = await setValueStatus(prepared.ok.scope, prepared.ok.data);
  if (!written.success) return written;
  return { success: true, data: { changed: written.data.changed, detail: await saved(code) } };
}

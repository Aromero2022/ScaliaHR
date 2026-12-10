"use server";

import { currentUserOrError } from "@/lib/auth/current-user";
import { can } from "@/lib/authz/can";
import { safeError } from "@/lib/errors/safe-error";
import { messages } from "@/lib/i18n/es-MX";
import type { MdfScope } from "@/lib/mdf/admin";
import { createConfigDraft, discardConfigDraft, publishConfigDraft, saveConfigDraft } from "@/lib/mdf/config-admin";
import { loadConfigEditor, type ConfigEditorRead } from "@/lib/mdf/config-read";
import { ConfigDraftRef, CreateConfigDraft, SaveConfigDraft, configInputError } from "@/lib/mdf/config-schema";
import { limitWrite } from "@/lib/rate-limit";
import { getClaims } from "@/lib/supabase/claims";

// D66 (Phase 11, PR 5e): «Configurar objetos» and «Configurar Employee
// Central». In D64's order: a write token (D28), zod built from the registry
// (D31; .strict(), so an object or field the registry does not list is
// refused before any table is named), a session of the tenant with AAL2,
// can() for admin.manage_object_config (edit), then lib/mdf/config-admin.ts
// writes the draft and its audit entry in one transaction (RLS asks the same
// key and AAL2 again; publishing checks both itself). An unexpected failure
// carries the request id (D27), a refusal its own text.
//
// No action revalidates a path (rule of PR 103): each returns the object's
// published version and draft as saved, read again under RLS (a failed read
// comes back as the editor's error: the write is committed by then, logged).

const t = messages.mdfConfig;
const e = t.errors;

export type ConfigActionResult =
  | { success: true; data: { message: string; editor: ConfigEditorRead } }
  | { success: false; error: string; field?: string };

/** The session's scope when it may change the configuration, or the text that says why not. */
async function authorize(): Promise<{ ok: MdfScope; error?: never } | { ok?: never; error: string }> {
  try {
    const claims = await getClaims();
    if (!claims?.tenantId) return { error: e.noSession };
    if (claims.aal !== "aal2") return { error: e.needsMfa };
    const { user, error } = await currentUserOrError();
    if (error) return { error };
    if (!user) return { error: e.noSession };
    const { allowed } = await can(user.id, "admin.manage_object_config", "edit");
    if (!allowed) return { error: e.noPermission };
    // AAL2 was read from the claims above: the scope carries it to RLS (requesting_aal2()).
    return { ok: { userId: claims.userId, tenantId: claims.tenantId, aal: "aal2" } };
  } catch (error) {
    return { error: await safeError("mdf.config.authorize", error, e.saveError) };
  }
}

export async function createConfigDraftAction(input: unknown): Promise<ConfigActionResult> {
  // limitWrite, zod and authorize, in that order (D28, D31).
  const limited = await limitWrite();
  if (limited) return { success: false, error: limited };
  const parsed = CreateConfigDraft.safeParse(input);
  if (!parsed.success) return { success: false, ...configInputError(parsed.error) };
  const auth = await authorize();
  if (auth.error !== undefined) return { success: false, error: auth.error };
  const written = await createConfigDraft(auth.ok, parsed.data.object);
  if (!written.success) return written;
  return { success: true, data: { message: t.editor.created(written.data.version), editor: await loadConfigEditor(parsed.data.object) } };
}

export async function saveConfigDraftAction(input: unknown): Promise<ConfigActionResult> {
  // limitWrite, zod and authorize, in that order (D28, D31).
  const limited = await limitWrite();
  if (limited) return { success: false, error: limited };
  const parsed = SaveConfigDraft.safeParse(input);
  if (!parsed.success) return { success: false, ...configInputError(parsed.error) };
  const auth = await authorize();
  if (auth.error !== undefined) return { success: false, error: auth.error };
  const written = await saveConfigDraft(auth.ok, parsed.data);
  if (!written.success) return written;
  return {
    success: true,
    data: { message: written.data.changed ? t.editor.saved : t.editor.unchanged, editor: await loadConfigEditor(parsed.data.object) },
  };
}

export async function discardConfigDraftAction(input: unknown): Promise<ConfigActionResult> {
  // limitWrite, zod and authorize, in that order (D28, D31).
  const limited = await limitWrite();
  if (limited) return { success: false, error: limited };
  const parsed = ConfigDraftRef.safeParse(input);
  if (!parsed.success) return { success: false, ...configInputError(parsed.error) };
  const auth = await authorize();
  if (auth.error !== undefined) return { success: false, error: auth.error };
  const written = await discardConfigDraft(auth.ok, parsed.data);
  if (!written.success) return written;
  return { success: true, data: { message: t.editor.discarded, editor: await loadConfigEditor(parsed.data.object) } };
}

export async function publishConfigDraftAction(input: unknown): Promise<ConfigActionResult> {
  // limitWrite, zod and authorize, in that order (D28, D31).
  const limited = await limitWrite();
  if (limited) return { success: false, error: limited };
  const parsed = ConfigDraftRef.safeParse(input);
  if (!parsed.success) return { success: false, ...configInputError(parsed.error) };
  const auth = await authorize();
  if (auth.error !== undefined) return { success: false, error: auth.error };
  const written = await publishConfigDraft(auth.ok, parsed.data);
  if (!written.success) return written;
  return { success: true, data: { message: t.editor.published(written.data.version), editor: await loadConfigEditor(parsed.data.object) } };
}

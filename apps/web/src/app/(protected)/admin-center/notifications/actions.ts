"use server";

import { requestLink } from "@scaliahr/email/urls";
import { fillNotificationTemplate } from "@scaliahr/email/notification-templates";
import { currentUserOrError } from "@/lib/auth/current-user";
import { can } from "@/lib/authz/can";
import { safeError } from "@/lib/errors/safe-error";
import { messages } from "@/lib/i18n/es-MX";
import {
  PreviewTemplate,
  ResetTemplate,
  SaveTemplateDraft,
  TemplateDraftRef,
  templateInputError,
  type TemplateField,
} from "@/lib/notifications/templates";
import {
  discardTemplateDraft,
  publishTemplateDraft,
  resetTemplate,
  saveTemplateDraft,
  type TemplateScope,
} from "@/lib/notifications/templates-admin";
import { loadPreviewTenant, loadTemplateEditor, type TemplateEditorRead } from "@/lib/notifications/templates-read";
import { limitWrite } from "@/lib/rate-limit";
import { getClaims } from "@/lib/supabase/claims";

// D66 (Phase 11, PR 5g): the notice editor. In D64's order: a write token
// (D28), zod (.strict(): an event, a locale or a key the editor does not send
// is refused, and the text rules are the database's), a session of the tenant
// with AAL2, can() for admin.manage_notifications, then
// lib/notifications/templates-admin.ts writes the draft and its audit entry in
// one transaction (RLS asks the same key and AAL2 again; publishing and going
// back to the platform's text check both themselves). An unexpected failure
// carries the request id (D27), a refusal its own text.
//
// The preview writes nothing: it fills the text with sample data on the
// server, as the worker does, and asks the key at view or edit.
//
// No action revalidates a path (rule of PR 103): each returns the pair's
// published version and draft as saved, read again under RLS.

const t = messages.notificationTemplates;
const e = t.errors;

export type TemplateActionResult =
  | { success: true; data: { message: string; editor: TemplateEditorRead } }
  | { success: false; error: string; field?: TemplateField };

export type PreviewActionResult = { success: true; data: { title: string; body: string } } | { success: false; error: string; field?: TemplateField };

/** The sample values the preview fills in: a request id of no request, and a workflow's name. */
const SAMPLE_REQUEST_ID = "00000000-0000-4000-8000-000000000000";

/** The platform's base URL, as lib/tenant/host.ts reads it: the link is never the tenant's text. */
function appBaseUrl(): string {
  return process.env.APP_BASE_URL || "http://localhost:3000";
}

/**
 * The session's scope when it may change the texts (edit) or read them (view
 * or edit), or the text that says why not.
 */
async function authorize(level: "edit" | "read"): Promise<{ ok: TemplateScope; error?: never } | { ok?: never; error: string }> {
  try {
    const claims = await getClaims();
    if (!claims?.tenantId) return { error: e.noSession };
    if (claims.aal !== "aal2") return { error: e.needsMfa };
    const { user, error } = await currentUserOrError();
    if (error) return { error };
    if (!user) return { error: e.noSession };
    const { allowed } = await can(user.id, "admin.manage_notifications", "edit");
    if (!allowed) {
      if (level === "edit") return { error: e.noPermission };
      const view = await can(user.id, "admin.manage_notifications", "view");
      if (!view.allowed) return { error: e.noPermissionToView };
    }
    // AAL2 was read from the claims above: the scope carries it to RLS (requesting_aal2()).
    return { ok: { userId: claims.userId, tenantId: claims.tenantId, aal: "aal2" } };
  } catch (error) {
    return { error: await safeError("notifications.template.authorize", error, level === "edit" ? e.saveError : e.previewError) };
  }
}

export async function saveTemplateDraftAction(input: unknown): Promise<TemplateActionResult> {
  // limitWrite, zod and authorize, in that order (D28, D31).
  const limited = await limitWrite();
  if (limited) return { success: false, error: limited };
  const parsed = SaveTemplateDraft.safeParse(input);
  if (!parsed.success) return { success: false, ...templateInputError(parsed.error) };
  const auth = await authorize("edit");
  if (auth.error !== undefined) return { success: false, error: auth.error };
  const written = await saveTemplateDraft(auth.ok, parsed.data);
  if (!written.success) return written;
  const { version, created, changed } = written.data;
  return {
    success: true,
    data: {
      message: created ? t.editor.created(version) : changed ? t.editor.saved : t.editor.unchanged,
      editor: await loadTemplateEditor(parsed.data.event, parsed.data.locale, "write"),
    },
  };
}

export async function discardTemplateDraftAction(input: unknown): Promise<TemplateActionResult> {
  // limitWrite, zod and authorize, in that order (D28, D31).
  const limited = await limitWrite();
  if (limited) return { success: false, error: limited };
  const parsed = TemplateDraftRef.safeParse(input);
  if (!parsed.success) return { success: false, ...templateInputError(parsed.error) };
  const auth = await authorize("edit");
  if (auth.error !== undefined) return { success: false, error: auth.error };
  const written = await discardTemplateDraft(auth.ok, parsed.data);
  if (!written.success) return written;
  return { success: true, data: { message: t.editor.discarded, editor: await loadTemplateEditor(parsed.data.event, parsed.data.locale, "write") } };
}

export async function publishTemplateDraftAction(input: unknown): Promise<TemplateActionResult> {
  // limitWrite, zod and authorize, in that order (D28, D31).
  const limited = await limitWrite();
  if (limited) return { success: false, error: limited };
  const parsed = TemplateDraftRef.safeParse(input);
  if (!parsed.success) return { success: false, ...templateInputError(parsed.error) };
  const auth = await authorize("edit");
  if (auth.error !== undefined) return { success: false, error: auth.error };
  const written = await publishTemplateDraft(auth.ok, parsed.data);
  if (!written.success) return written;
  return {
    success: true,
    data: { message: t.editor.published(written.data.version), editor: await loadTemplateEditor(parsed.data.event, parsed.data.locale, "write") },
  };
}

export async function resetTemplateAction(input: unknown): Promise<TemplateActionResult> {
  // limitWrite, zod and authorize, in that order (D28, D31).
  const limited = await limitWrite();
  if (limited) return { success: false, error: limited };
  const parsed = ResetTemplate.safeParse(input);
  if (!parsed.success) return { success: false, ...templateInputError(parsed.error) };
  const auth = await authorize("edit");
  if (auth.error !== undefined) return { success: false, error: auth.error };
  const written = await resetTemplate(auth.ok, parsed.data);
  if (!written.success) return written;
  return {
    success: true,
    data: { message: t.editor.resetDone(written.data.version), editor: await loadTemplateEditor(parsed.data.event, parsed.data.locale, "write") },
  };
}

/**
 * The text as the worker would send it, filled with sample data: the
 * company's name, a sample workflow and a link to a sample request on the
 * company's own subdomain. Nothing is saved, so there is no transaction and
 * no audit entry.
 */
export async function previewTemplateAction(input: unknown): Promise<PreviewActionResult> {
  // limitWrite, zod and authorize, in that order (D28, D31).
  const limited = await limitWrite();
  if (limited) return { success: false, error: limited };
  const parsed = PreviewTemplate.safeParse(input);
  if (!parsed.success) return { success: false, ...templateInputError(parsed.error) };
  const auth = await authorize("read");
  if (auth.error !== undefined) return { success: false, error: auth.error };
  try {
    const tenant = await loadPreviewTenant();
    const { locale, subject, body } = parsed.data;
    const filled = fillNotificationTemplate(
      { subject, body },
      { companyName: tenant.name, workflowName: t.editor.sampleWorkflow[locale], link: requestLink(appBaseUrl(), tenant.slug, SAMPLE_REQUEST_ID) },
      locale,
    );
    return { success: true, data: filled };
  } catch (error) {
    return { success: false, error: await safeError("notifications.template.preview", error, e.previewError) };
  }
}
